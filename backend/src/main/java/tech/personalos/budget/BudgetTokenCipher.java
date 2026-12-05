package tech.personalos.budget;

import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.security.SecureRandom;
import java.util.Base64;
import javax.crypto.Cipher;
import javax.crypto.spec.GCMParameterSpec;
import javax.crypto.spec.SecretKeySpec;
import org.springframework.stereotype.Component;

@Component
class BudgetTokenCipher {
    private final SecretKeySpec key;
    private final SecureRandom random = new SecureRandom();
    BudgetTokenCipher(BudgetSettings settings) {
        if (!settings.enabled()) { key = null; return; }
        try {
            byte[] bytes = Base64.getDecoder().decode(settings.encryptionKey());
            if (bytes.length != 32) throw new IllegalArgumentException();
            key = new SecretKeySpec(bytes, "AES");
        } catch (IllegalArgumentException e) {
            throw new IllegalArgumentException("Budget encryption key must be Base64-encoded 32 bytes");
        }
    }
    String encrypt(String itemId, String value) {
        try {
            byte[] nonce = new byte[12]; random.nextBytes(nonce);
            Cipher cipher = cipher(Cipher.ENCRYPT_MODE, itemId, nonce);
            byte[] encrypted = cipher.doFinal(value.getBytes(StandardCharsets.UTF_8));
            return Base64.getEncoder().encodeToString(ByteBuffer.allocate(12 + encrypted.length)
                    .put(nonce).put(encrypted).array());
        } catch (Exception e) { throw new IllegalStateException("Budget token encryption failed"); }
    }
    String decrypt(String itemId, String value) {
        try {
            ByteBuffer bytes = ByteBuffer.wrap(Base64.getDecoder().decode(value));
            byte[] nonce = new byte[12]; bytes.get(nonce);
            byte[] encrypted = new byte[bytes.remaining()]; bytes.get(encrypted);
            return new String(cipher(Cipher.DECRYPT_MODE, itemId, nonce).doFinal(encrypted), StandardCharsets.UTF_8);
        } catch (Exception e) { throw new IllegalStateException("Budget token decryption failed"); }
    }
    private Cipher cipher(int mode, String itemId, byte[] nonce) throws Exception {
        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(mode, key, new GCMParameterSpec(128, nonce));
        cipher.updateAAD(itemId.getBytes(StandardCharsets.UTF_8));
        return cipher;
    }
}
