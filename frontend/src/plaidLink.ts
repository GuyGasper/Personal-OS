type LinkOptions = {
  token: string;
  receivedRedirectUri?: string;
  onSuccess: (publicToken: string | null) => void;
  onExit: (error: unknown) => void;
};

export type PlaidLink = { open(): void; destroy(): void };
type PlaidSdk = { create(options: LinkOptions): PlaidLink };

declare global { interface Window { Plaid?: PlaidSdk } }

let pendingSdk: Promise<PlaidSdk> | undefined;

export function loadPlaidLink(): Promise<PlaidSdk> {
  if (window.Plaid) return Promise.resolve(window.Plaid);
  if (pendingSdk) return pendingSdk;
  pendingSdk = new Promise<PlaidSdk>((resolve, reject) => {
    const script = document.createElement('script');
    script.src = 'https://cdn.plaid.com/link/v2/stable/link-initialize.js';
    script.async = true;
    const timeout = window.setTimeout(fail, 15_000);
    function fail() {
      window.clearTimeout(timeout);
      script.remove();
      reject(new Error('Could not load Plaid Link'));
    }
    script.onload = () => {
      window.clearTimeout(timeout);
      if (window.Plaid) resolve(window.Plaid);
      else fail();
    };
    script.onerror = fail;
    document.head.append(script);
  }).catch(error => {
    pendingSdk = undefined;
    throw error;
  });
  return pendingSdk;
}
