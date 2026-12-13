package dev.helm.phone;

import android.content.Context;
import android.content.SharedPreferences;
import org.json.JSONObject;
import java.io.*;
import java.net.*;
import javax.net.ssl.HttpsURLConnection;
import java.nio.charset.StandardCharsets;

final class Link {
    static SharedPreferences store(Context c) { return c.getSharedPreferences("helm", Context.MODE_PRIVATE); }

    static JSONObject post(String base, String path, String key, JSONObject data) throws Exception {
        HttpsURLConnection c = (HttpsURLConnection) new URL(base + "/api/phone-control/" + path).openConnection();
        try {
            c.setInstanceFollowRedirects(false);
            c.setConnectTimeout(8000);
            c.setReadTimeout(33000);
            c.setUseCaches(false);
            c.setDoOutput(true);
            c.setRequestMethod("POST");
            c.setRequestProperty("Authorization", key);
            c.setRequestProperty("Content-Type", "application/json");
            byte[] bytes = data.toString().getBytes(StandardCharsets.UTF_8);
            c.setFixedLengthStreamingMode(bytes.length);
            try (OutputStream output = c.getOutputStream()) { output.write(bytes); }
            int status = c.getResponseCode();
            if (status == 403) throw new SecurityException("This link expired or Helm disconnected the phone.");
            if (status != 200) throw new IOException("Helm could not finish this request.");
            ByteArrayOutputStream result = new ByteArrayOutputStream();
            try (InputStream input = c.getInputStream()) {
                byte[] block = new byte[4096];
                int n;
                while ((n = input.read(block)) >= 0) {
                    if (result.size() + n > 32768) throw new IOException();
                    result.write(block, 0, n);
                }
            }
            return new JSONObject(result.toString("UTF-8"));
        } finally { c.disconnect(); }
    }
}
