package dev.helm.phone;

import android.app.*;
import android.content.*;
import android.os.*;
import android.provider.Settings;
import android.view.*;
import android.widget.*;
import java.net.URI;
import org.json.JSONObject;

public final class Setup extends Activity {
    private String base, code;
    private TextView status;
    private Button allow;

    public void onCreate(Bundle state) {
        super.onCreate(state);
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_SECURE);
        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        int pad = (int)(24 * getResources().getDisplayMetrics().density);
        root.setPadding(pad, pad, pad, pad);
        ScrollView scroll = new ScrollView(this);
        scroll.addView(root);
        setContentView(scroll);
        TextView title = new TextView(this);
        title.setText("Helm phone control");
        title.setTextSize(26);
        root.addView(title);
        status = new TextView(this);
        status.setTextSize(17);
        status.setPadding(0, pad, 0, pad);
        root.addView(status);
        allow = new Button(this);
        allow.setFilterTouchesWhenObscured(true);
        root.addView(allow);
        SharedPreferences store = Link.store(this);
        if (store.contains("secret") && !getIntent().hasExtra("link")) {
            connected();
            return;
        }
        try {
            URI url = new URI(getIntent().getStringExtra("link"));
            if (!"https".equals(url.getScheme()) || url.getHost() == null || url.getUserInfo() != null
                || !url.getRawFragment().matches("phone=[A-Za-z0-9_-]{43}")) throw new IllegalArgumentException();
            base = "https://" + url.getRawAuthority();
            code = url.getRawFragment().substring(6);
        } catch (Exception e) {
            status.setText("Open Devices in Helm and tap Set up phone control.");
            allow.setVisibility(View.GONE);
            return;
        }
        status.setText("Connect only if you know this Helm address.\n\n" + base +
            "\n\nAgents on this network can open apps, read your screen, take screenshots, tap, swipe and type. They can see private messages.\n\nYou can stop access from the notification.");
        allow.setText("Connect to Helm");
        allow.setOnClickListener(v -> {
            allow.setEnabled(false);
            if (Control.active != null) Control.active.stopControl();
            new Thread(() -> {
                try {
                    JSONObject answer = Link.post(base, "pair", "Invite " + code, new JSONObject());
                    if (!store.edit().putString("base", base).putString("name", answer.getString("name"))
                        .putString("secret", answer.getString("secret")).commit()) throw new Exception();
                    runOnUiThread(this::connected);
                } catch (Exception e) {
                    runOnUiThread(() -> {
                        status.setText("Could not connect. Make a new link in Helm.");
                        allow.setVisibility(View.GONE);
                    });
                }
            }).start();
        });
    }

    private void connected() {
        status.setText(Link.store(this).getString("name", "") + " is paired with " +
            Link.store(this).getString("base", "") + ".\n\nChoose Helm phone control in Accessibility. Turn it on to let agents use this phone. Tap Stop in the notification to turn it off.");
        allow.setEnabled(true);
        allow.setText("Open Accessibility");
        allow.setOnClickListener(v -> startActivity(new Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS)));
        if (Build.VERSION.SDK_INT >= 33 && !getSystemService(NotificationManager.class).areNotificationsEnabled())
            requestPermissions(new String[]{"android.permission.POST_NOTIFICATIONS"}, 1);
    }
}
