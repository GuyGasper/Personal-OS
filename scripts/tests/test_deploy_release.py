import copy
import importlib.util
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import Mock, patch

spec = importlib.util.spec_from_file_location("deploy_release", Path(__file__).parents[1] / "deploy-release.py")
deploy = importlib.util.module_from_spec(spec)
spec.loader.exec_module(deploy)

SOURCE = "a" * 40
IMAGES = {component: f"iad.ocir.io/tenancy/personal-os/{component}@sha256:" + str(index) * 64
          for index, component in enumerate(deploy.COMPONENTS, 1)}


class FakeDeployment:
    image = staticmethod(deploy.Deployment.image)

    def __init__(self):
        self.deployments = {
            name: {"metadata": {"resourceVersion": "1"}, "spec": {
                "replicas": 1, "template": {"spec": {"containers": [{"name": container, "image": component + ":old"}]}}
            }} for component, (name, container) in deploy.COMPONENTS.items()
        }
        self.patches = []
        self.fail_preflight = None
        self.fail_rollout = None
        self.fail_patch = None
        self.raced = False

    def get(self, name):
        return copy.deepcopy(self.deployments[name])

    def load_balancer_ip(self):
        return "129.153.0.152"

    def patch(self, name, container, expected, desired, dry_run=False):
        if dry_run and name == self.fail_preflight:
            raise RuntimeError("Preflight rejected")
        if not dry_run and name == self.fail_patch and desired in IMAGES.values():
            raise RuntimeError("Patch rejected")
        self.patches.append((name, desired, dry_run))
        if not dry_run:
            pod = self.deployments[name]["spec"]["template"]["spec"]
            current = pod["containers"][0]
            if current["image"] != expected:
                raise RuntimeError("Concurrent image update")
            current["image"] = desired
            pod.setdefault("nodeSelector", {})["workload"] = deploy.NAMESPACE

    def rollback(self, name, container, expected, desired, database_snapshot):
        self.patch(name, container, expected, desired)

    def rollout(self, name, seconds=300):
        image = self.deployments[name]["spec"]["template"]["spec"]["containers"][0]["image"]
        if name == self.fail_rollout and image in IMAGES.values():
            raise RuntimeError("Rollout failed")


class DeployReleaseTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.path = Path(self.temp.name)
        self.client = FakeDeployment()
        self.smoke = Mock()

    def run_deploy(self, dry_run=False):
        deploy.promote(self.client, IMAGES, self.smoke, self.path / "previous.json", dry_run)

    def assert_previous(self):
        for component, (name, container) in deploy.COMPONENTS.items():
            self.assertEqual(self.client.image(self.client.get(name), container), component + ":old")

    def test_dry_run_validates_both_patches_without_changing_images(self):
        self.run_deploy(dry_run=True)
        self.assert_previous()
        self.assertTrue(all(call[2] for call in self.client.patches))
        self.smoke.assert_not_called()

    def test_second_preflight_failure_cannot_change_first_deployment(self):
        self.client.fail_preflight = "personal-os-frontend"
        with self.assertRaisesRegex(RuntimeError, "Preflight"):
            self.run_deploy()
        self.assert_previous()
        self.assertTrue(all(call[2] for call in self.client.patches))

    def test_second_patch_failure_restores_the_first_deployment(self):
        self.client.fail_patch = "personal-os-frontend"
        with self.assertRaisesRegex(RuntimeError, "Patch rejected"):
            self.run_deploy()
        self.assert_previous()

    def test_patch_response_loss_still_restores_the_changed_image(self):
        original = self.client.patch
        def patch_then_timeout(name, container, expected, desired, dry_run=False):
            original(name, container, expected, desired, dry_run)
            if not dry_run and name == "personal-os-frontend" and desired == IMAGES["frontend"]:
                raise RuntimeError("Patch response lost after apply")
        self.client.patch = patch_then_timeout
        with self.assertRaisesRegex(RuntimeError, "response lost"):
            self.run_deploy()
        self.assert_previous()

    def test_rollout_failure_restores_both_previous_images(self):
        self.client.fail_rollout = "personal-os-frontend"
        with self.assertRaisesRegex(RuntimeError, "Rollout failed"):
            self.run_deploy()
        self.assert_previous()
        self.smoke.assert_not_called()

    def test_only_one_component_can_be_updating_at_a_time(self):
        pending = set()
        original_patch = self.client.patch
        original_rollout = self.client.rollout

        def patch_with_capacity_check(name, container, expected, desired, dry_run=False):
            if not dry_run and desired in IMAGES.values():
                if pending - {name}:
                    raise RuntimeError("Another component still needs rollout capacity")
                pending.add(name)
            return original_patch(name, container, expected, desired, dry_run)

        def complete_rollout(name, seconds=300):
            original_rollout(name, seconds)
            pending.discard(name)

        self.client.patch = patch_with_capacity_check
        self.client.rollout = complete_rollout
        self.run_deploy()
        self.assertEqual(pending, set())
        self.smoke.assert_called_once()

    def test_api_rollout_failure_leaves_frontend_untouched(self):
        self.client.fail_rollout = "personal-os-api"
        with self.assertRaisesRegex(RuntimeError, "Rollout failed"):
            self.run_deploy()
        self.assert_previous()
        self.assertFalse(any(name == "personal-os-frontend" and not dry_run
                             for name, image, dry_run in self.client.patches))
        self.smoke.assert_not_called()

    def test_https_failure_restores_both_images(self):
        self.smoke.side_effect = RuntimeError("HTTPS failed")
        with patch.object(deploy.time, "sleep"), self.assertRaisesRegex(RuntimeError, "HTTPS"):
            self.run_deploy()
        self.assert_previous()
        self.assertEqual(self.smoke.call_count, 3)

    def test_success_checks_https_and_records_previous_images(self):
        self.run_deploy()
        for component, (name, container) in deploy.COMPONENTS.items():
            self.assertEqual(self.client.image(self.client.get(name), container), IMAGES[component])
        self.smoke.assert_called_once_with("129.153.0.152")
        previous = json.loads((self.path / "previous.json").read_text())["images"]
        self.assertEqual(previous, {"api": "api:old", "frontend": "frontend:old"})

    def test_rejects_another_commits_release_and_mutable_images(self):
        path = self.path / "release.json"
        path.write_text(json.dumps({"tag": "b"*40, "platform": "linux/arm64"}))
        with self.assertRaisesRegex(ValueError, "this commit"):
            deploy.release_images(path, SOURCE, "iad.ocir.io", "tenancy")
        data = {"tag": SOURCE, "platform": "linux/arm64", "api_image": IMAGES["api"], "frontend_image": "other.example/repo:latest"}
        path.write_text(json.dumps(data))
        with self.assertRaisesRegex(ValueError, "private frontend repository"):
            deploy.release_images(path, SOURCE, "iad.ocir.io", "tenancy")

    def test_does_not_overwrite_an_external_image_change_during_rollback(self):
        def fail_and_change(ip):
            self.client.deployments["personal-os-api"]["spec"]["template"]["spec"]["containers"][0]["image"] = "external:change"
            raise RuntimeError("HTTPS failure")
        self.smoke.side_effect = fail_and_change
        with patch.object(deploy.time, "sleep"), self.assertRaisesRegex(RuntimeError, "HTTPS"):
            self.run_deploy()
        self.assertEqual(self.client.image(self.client.get("personal-os-api"), "api"), "external:change")

    def test_patch_carries_resource_version_and_only_target_container(self):
        client = deploy.Deployment("selected-context")
        document = self.client.get("personal-os-api")
        with patch.object(client, "get", return_value=document), patch.object(client, "kubectl") as kubectl:
            client.patch("personal-os-api", "api", "api:old", IMAGES["api"])
        payload = json.loads(kubectl.call_args.kwargs["input_text"])
        self.assertEqual(payload["metadata"], {"resourceVersion": "1"})
        pod = payload["spec"]["template"]["spec"]
        self.assertEqual(len(pod["containers"]), 1)
        api = pod["containers"][0]
        self.assertEqual((api["name"], api["image"]), ("api", IMAGES["api"]))
        self.assertEqual(api["envFrom"], [])
        self.assertEqual(api["env"], [{"name": key, "valueFrom": {"secretKeyRef": {
            "name": "database-credentials", "key": key, "optional": False}}}
            for key in ("JDBC_URL", "DB_USERNAME", "DB_PASSWORD")] + [
            {"name": key, "valueFrom": {"secretKeyRef": {"name": "budget-plaid-credentials", "key": key, "optional": True}}}
            for key in ("BUDGET_ENABLED", "BUDGET_API_TOKEN", "BUDGET_TOKEN_ENCRYPTION_KEY", "PLAID_CLIENT_ID",
                        "PLAID_SECRET", "PLAID_ENVIRONMENT", "PLAID_REDIRECT_URI",
                        "TASTYTRADE_CLIENT_SECRET", "TASTYTRADE_REFRESH_TOKEN")])
        self.assertEqual(api["volumeMounts"], [{"name": "database-ca", "mountPath": "/etc/database", "readOnly": True}])
        self.assertEqual(pod["volumes"][0]["secret"]["items"], [{"key": "DB_SSL_ROOT_CERT", "path": "root.crt"}])
        self.assertNotIn("replicas", payload["spec"])


    def test_patches_restore_worker_selector_on_both_components_and_dry_runs(self):
        client = deploy.Deployment("selected-context")
        for component, (name, container) in deploy.COMPONENTS.items():
            for selector in (None, {}, {"workload": "wrong-worker"}, {"workload": deploy.NAMESPACE}):
                for dry_run in (False, True):
                    with self.subTest(component=component, selector=selector, dry_run=dry_run):
                        document = self.client.get(name)
                        document["spec"]["template"]["spec"]["nodeSelector"] = selector
                        with patch.object(client, "get", return_value=document), patch.object(client, "kubectl") as kubectl:
                            client.patch(name, container, component + ":old", IMAGES[component], dry_run=dry_run)
                        payload = json.loads(kubectl.call_args.kwargs["input_text"])
                        self.assertEqual(payload["spec"]["template"]["spec"]["nodeSelector"],
                                         {"workload": deploy.NAMESPACE})
                        self.assertIn("--type=strategic", kubectl.call_args.args)
                        self.assertEqual("--dry-run=server" in kubectl.call_args.args, dry_run)

    def test_image_rollback_keeps_worker_selector_on_both_components(self):
        client = deploy.Deployment("selected-context")
        for component, (name, container) in deploy.COMPONENTS.items():
            with self.subTest(component=component):
                document = self.client.get(name)
                document["spec"]["template"]["spec"]["containers"][0]["image"] = IMAGES[component]
                with patch.object(client, "get", return_value=document), patch.object(client, "kubectl") as kubectl:
                    client.patch(name, container, IMAGES[component], component + ":old")
                pod = json.loads(kubectl.call_args.kwargs["input_text"])["spec"]["template"]["spec"]
                self.assertEqual(pod["nodeSelector"], {"workload": deploy.NAMESPACE})
                self.assertEqual(pod["containers"][0]["image"], component + ":old")

    def test_unchanged_images_still_reconcile_missing_and_wrong_worker_selectors(self):
        for component, (name, container) in deploy.COMPONENTS.items():
            pod = self.client.deployments[name]["spec"]["template"]["spec"]
            pod["containers"][0]["image"] = IMAGES[component]
            if component == "frontend":
                pod["nodeSelector"] = {"workload": "wrong-worker", "disk": "ssd"}
        self.run_deploy()
        for name, container in deploy.COMPONENTS.values():
            self.assertTrue(any(target == name and not dry_run for target, image, dry_run in self.client.patches))
            self.assertEqual(self.client.get(name)["spec"]["template"]["spec"]["nodeSelector"]["workload"], deploy.NAMESPACE)
        self.assertEqual(self.client.get(deploy.COMPONENTS["frontend"][0])["spec"]["template"]["spec"]["nodeSelector"]["disk"], "ssd")
        self.smoke.assert_called_once()

    def test_successful_rollout_with_missing_selector_cannot_pass_release(self):
        original = self.client.rollout
        def lose_selector(name, seconds=300):
            original(name, seconds)
            if seconds == 300:
                self.client.deployments[name]["spec"]["template"]["spec"].pop("nodeSelector", None)
        self.client.rollout = lose_selector
        with self.assertRaisesRegex(RuntimeError, "must select the workload="):
            self.run_deploy()
        self.assert_previous()
        self.smoke.assert_not_called()

    def test_database_configuration_preserves_other_environment_sources(self):
        document = self.client.get("personal-os-api")
        pod = document["spec"]["template"]["spec"]
        pod["containers"][0]["envFrom"] = [
            {"configMapRef": {"name": "application-settings"}},
            {"secretRef": {"name": "database-credentials", "optional": True}}]
        patch = {"name": "api"}
        deploy.Deployment.database_patch(document, patch)
        self.assertEqual(patch["envFrom"], [
            {"configMapRef": {"name": "application-settings"}}])
        # A subsequent promotion must accept the references installed by this one.
        pod["containers"][0]["env"] = patch["env"]
        deploy.Deployment.database_patch(document, {})
        pod["volumes"] = [{"name": "database-ca", "emptyDir": {}}]
        with self.assertRaisesRegex(ValueError, "another source"):
            deploy.Deployment.database_patch(document, {})

    def test_frontend_patch_does_not_receive_database_credentials(self):
        client = deploy.Deployment("selected-context")
        document = self.client.get("personal-os-frontend")
        with patch.object(client, "get", return_value=document), patch.object(client, "kubectl") as kubectl:
            client.patch("personal-os-frontend", "frontend", "frontend:old", IMAGES["frontend"])
        payload = json.loads(kubectl.call_args.kwargs["input_text"])
        self.assertEqual(payload["spec"]["template"]["spec"], {
            "nodeSelector": {"workload": "personal-os"},
            "containers": [{"name": "frontend", "image": IMAGES["frontend"]}]})

    def test_kubectl_targets_only_the_personal_os_namespace(self):
        client = deploy.Deployment("shared-cluster-context")
        with patch.object(deploy.subprocess, "run") as run:
            run.return_value.returncode = 0
            run.return_value.stdout = "{}"
            client.kubectl("get", "deployment", "personal-os-api")
        command = run.call_args.args[0]
        self.assertEqual(command[command.index("--namespace") + 1], "personal-os")
        self.assertEqual(command[command.index("--context") + 1], "shared-cluster-context")

    def test_reads_the_personal_os_load_balancer_service(self):
        client = deploy.Deployment("shared-cluster-context")
        with patch.object(client, "kubectl", return_value=json.dumps({
            "status": {"loadBalancer": {"ingress": [{"ip": "129.158.40.64"}]}}
        })) as kubectl:
            self.assertEqual(client.load_balancer_ip(), "129.158.40.64")
        kubectl.assert_called_once_with("get", "service", "personal-os-web", "-o", "json")

    def test_rejects_wedding_images_before_deploying(self):
        path = self.path / "release.json"
        path.write_text(json.dumps({"tag": SOURCE, "platform": "linux/arm64", **{
            name + "_image": value.replace("/personal-os/", "/sg-wedding/")
            for name, value in IMAGES.items()
        }}))
        with self.assertRaisesRegex(ValueError, "private api repository"):
            deploy.release_images(path, SOURCE, "iad.ocir.io", "tenancy")

    def test_rejects_conflicting_database_environment_and_mounts(self):
        document = self.client.get("personal-os-api")
        api = document["spec"]["template"]["spec"]["containers"][0]
        api["env"] = [{"name": "JDBC_URL", "value": "conflicting-connection"}]
        with self.assertRaisesRegex(ValueError, "conflicting database"):
            deploy.Deployment.database_patch(document, {})
        del api["env"]
        api["volumeMounts"] = [{"name": "other", "mountPath": "/etc/database"}]
        with self.assertRaisesRegex(ValueError, "another volume"):
            deploy.Deployment.database_patch(document, {})

    def test_rollback_removes_new_requirements_when_secret_keys_are_missing(self):
        client = deploy.Deployment("selected-context")
        document = self.client.get("personal-os-api")
        snapshot = client.database_snapshot(document)
        pod = document["spec"]["template"]["spec"]
        api = pod["containers"][0]
        api["image"] = IMAGES["api"]
        api["envFrom"] = [{"configMapRef": {"name": "keep-other-settings"}}]
        with patch.object(client, "get", return_value=document), patch.object(client, "kubectl") as kubectl:
            client.rollback("personal-os-api", "api", IMAGES["api"], "api:old", snapshot)
        restored = json.loads(kubectl.call_args.kwargs["input_text"])["spec"]["template"]["spec"]
        self.assertEqual(restored["nodeSelector"], {"workload": "personal-os"})
        self.assertEqual(restored["containers"][0]["image"], "api:old")
        self.assertEqual(restored["volumes"], [{"name": "database-ca", "$patch": "delete"}])
        restored_api = restored["containers"][0]
        self.assertEqual(restored_api["envFrom"], api["envFrom"])
        self.assertTrue(all(item["$patch"] == "delete" for item in restored_api["env"]))
        self.assertEqual(restored_api["volumeMounts"], [{"mountPath": "/etc/database", "$patch": "delete"}])

    def test_rollback_restores_existing_database_configuration(self):
        document = self.client.get("personal-os-api")
        pod = document["spec"]["template"]["spec"]
        api = pod["containers"][0]
        api["envFrom"] = [{"secretRef": {"name": "database-credentials", "optional": True}}]
        api["volumeMounts"] = [{"name": "database-ca", "mountPath": "/etc/database", "readOnly": True}]
        pod["volumes"] = [{"name": "database-ca", "secret": {"secretName": "database-credentials", "optional": True}}]
        snapshot = deploy.Deployment.database_snapshot(document)
        restored = {}
        volumes = deploy.Deployment.restore_database_patch(document, restored, snapshot)
        self.assertEqual(restored["envFrom"], api["envFrom"])
        self.assertEqual(restored["volumeMounts"], api["volumeMounts"])
        self.assertEqual(volumes, pod["volumes"])

    def test_budget_secret_refs_reject_direct_overrides_and_survive_rollback(self):
        document = self.client.get("personal-os-api")
        api = document["spec"]["template"]["spec"]["containers"][0]
        api["env"] = [{"name": "PLAID_SECRET", "value": "conflicting-override"}]
        with self.assertRaisesRegex(ValueError, "conflicting budgeting"):
            deploy.Deployment.add_budget_secret_refs(document, {"env": []})
        api["env"] = [{"name": "BUDGET_ENABLED", "valueFrom": {"secretKeyRef": {
            "name": "budget-plaid-credentials", "key": "BUDGET_ENABLED", "optional": True}}}]
        snapshot = deploy.Deployment.database_snapshot(document)
        restored = {}
        deploy.Deployment.restore_database_patch(document, restored, snapshot)
        self.assertIn(api["env"][0], restored["env"])
        self.assertIn({"name": "PLAID_SECRET", "$patch": "delete"}, restored["env"])

if __name__ == "__main__":
    unittest.main()
