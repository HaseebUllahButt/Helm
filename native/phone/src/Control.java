package dev.helm.phone;

import android.accessibilityservice.AccessibilityService;
import android.accessibilityservice.GestureDescription;
import android.app.*;
import android.content.*;
import android.graphics.*;
import android.hardware.HardwareBuffer;
import android.net.Uri;
import android.os.*;
import android.util.Base64;
import android.view.Display;
import android.view.accessibility.*;
import java.io.ByteArrayOutputStream;
import java.util.concurrent.*;
import org.json.*;

public final class Control extends AccessibilityService {
    static volatile Control active;
    private volatile boolean running;
    private Thread connection;
    private String target;
    private boolean touching;
    private long lastInteraction;
    private final Handler ui = new Handler(Looper.getMainLooper());

    protected void onServiceConnected() {
        if (running) return;
        SharedPreferences p = Link.store(this);
        NotificationManager manager = getSystemService(NotificationManager.class);
        manager.createNotificationChannel(new NotificationChannel("control", "Phone control", NotificationManager.IMPORTANCE_LOW));
        if (!p.contains("secret") || !visible()) { disableSelf(); return; }
        active = this;
        running = true;
        notice("Agents can use this phone");
        String base = p.getString("base", "");
        String key = "Phone " + p.getString("secret", "");
        connection = new Thread(() -> listen(base, key), "Helm");
        connection.start();
    }

    private boolean visible() {
        NotificationManager manager = getSystemService(NotificationManager.class);
        return manager.areNotificationsEnabled() &&
            manager.getNotificationChannel("control").getImportance() != NotificationManager.IMPORTANCE_NONE;
    }
    private void notice(String text) {
        PendingIntent stop = PendingIntent.getBroadcast(this, 0, new Intent(this, Stop.class), PendingIntent.FLAG_IMMUTABLE);
        PendingIntent setup = PendingIntent.getActivity(this, 0, new Intent(this, Setup.class), PendingIntent.FLAG_IMMUTABLE);
        getSystemService(NotificationManager.class).notify(1, new Notification.Builder(this, "control")
            .setSmallIcon(android.R.drawable.ic_menu_view).setContentTitle("Helm phone control is on")
            .setContentText(text).setOngoing(true).setOnlyAlertOnce(true).setContentIntent(setup)
            .addAction(new Notification.Action.Builder(null, "Stop", stop).build()).build());
    }
    private void end() {
        running = false;
        if (active == this) active = null;
        if (connection != null) connection.interrupt();
        getSystemService(NotificationManager.class).cancel(1);
    }
    void stopControl() { end(); disableSelf(); }
    public boolean onUnbind(Intent i) { end(); return super.onUnbind(i); }
    public void onDestroy() { end(); super.onDestroy(); }
    public void onInterrupt() { target = null; }
    public void onAccessibilityEvent(AccessibilityEvent event) {
        int type = event.getEventType();
        if (type == AccessibilityEvent.TYPE_TOUCH_INTERACTION_START) touching = true;
        if (type == AccessibilityEvent.TYPE_TOUCH_INTERACTION_END) touching = false;
        if (type != AccessibilityEvent.TYPE_WINDOW_STATE_CHANGED) lastInteraction = SystemClock.uptimeMillis();
    }

    private void listen(String base, String key) {
        int delay = 1000;
        while (running && Thread.currentThread() == connection) {
            try {
                JSONObject job = Link.post(base, "receive", key, new JSONObject());
                delay = 1000;
                if (!job.has("id") || !running) continue;
                CompletableFuture<JSONObject> result = new CompletableFuture<>();
                long deadline = SystemClock.elapsedRealtime() + 3000;
                ui.post(() -> {
                    try {
                        if (!running || SystemClock.elapsedRealtime() > deadline || result.isDone()) throw new Exception("Phone is busy.");
                        act(job.getJSONArray("args"), result);
                    } catch (Exception e) { fail(result, e.getMessage()); }
                });
                JSONObject answer;
                try { answer = result.get(6, TimeUnit.SECONDS); }
                catch (TimeoutException e) {
                    result.cancel(false);
                    answer = new JSONObject().put("error", "No result. Check the phone.");
                }
                if (running) Link.post(base, "answer", key, new JSONObject().put("id", job.getString("id")).put("result", answer));
            } catch (SecurityException revoked) {
                Link.store(this).edit().clear().commit();
                ui.post(this::stopControl);
                return;
            } catch (Exception offline) {
                if (!running) return;
                try { Thread.sleep(delay); } catch (InterruptedException e) { return; }
                delay = Math.min(delay * 2, 30000);
            }
        }
    }

    private boolean unlocked() {
        return getSystemService(PowerManager.class).isInteractive()
            && !getSystemService(KeyguardManager.class).isKeyguardLocked();
    }

    private static void fail(CompletableFuture<JSONObject> out, String why) {
        try { out.complete(new JSONObject().put("error", why == null ? "Android declined the action." : why)); }
        catch (JSONException impossible) { out.completeExceptionally(impossible); }
    }
    private static void done(CompletableFuture<JSONObject> out, String text) {
        try { out.complete(new JSONObject().put("text", text)); }
        catch (JSONException impossible) { out.completeExceptionally(impossible); }
    }
    private boolean matches(AccessibilityNodeInfo root) {
        return root != null && target != null && target.equals(String.valueOf(root.getPackageName()));
    }
    private void act(JSONArray a, CompletableFuture<JSONObject> out) throws Exception {
        String cmd = a.getString(0);
        if (!visible() || !unlocked()) throw new Exception("Unlock the phone and keep Helm notifications on.");
        boolean read = "look".equals(cmd) || "shot".equals(cmd);
        if (!read && (touching || SystemClock.uptimeMillis() - lastInteraction < 1400))
            throw new Exception("The screen is busy. Wait for a pause.");
        if ("open".equals(cmd) && a.length() == 2 || "draft".equals(cmd) && a.length() == 3) {
            String pkg = "draft".equals(cmd) ? "com.whatsapp" : a.getString(1);
            if ("whatsapp".equals(pkg)) pkg = "com.whatsapp";
            if ("business".equals(pkg)) pkg = "com.whatsapp.w4b";
            if ("calculator".equals(pkg)) pkg = "com.transsion.calculator";
            if (pkg.equals("com.android.settings") || pkg.equals(getPackageName()) || pkg.contains("permissioncontroller"))
                throw new Exception("Use the phone for system permissions.");
            Intent launch = getPackageManager().getLaunchIntentForPackage(pkg);
            if (launch == null) throw new Exception("No matching app. Give its Android package name.");
            if ("draft".equals(cmd)) {
                String number = a.getString(1).replaceFirst("^\\+", "");
                if (!number.matches("[1-9][0-9]{6,14}")) throw new Exception("Include the country code.");
                Uri uri = Uri.parse("whatsapp://send").buildUpon().appendQueryParameter("phone", number)
                    .appendQueryParameter("text", a.getString(2)).build();
                launch = new Intent(Intent.ACTION_VIEW, uri).setPackage(pkg);
            }
            target = null;
            startActivity(launch.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
            target = pkg;
            notice("Helm requested " + pkg);
            done(out, "Asked Android to open " + pkg + ". Check it with look.");
            return;
        }
        AccessibilityNodeInfo root = getRootInActiveWindow();
        if (!matches(root)) throw new Exception("The active app changed. Open the requested app first.");
        if (hasPassword(root)) throw new Exception("Use the phone for private fields.");
        if ("look".equals(cmd)) {
            StringBuilder text = new StringBuilder(target + "\n");
            describe(root, text);
            done(out, text.toString());
        } else if ("shot".equals(cmd)) {
            capture(out);
        } else if ("back".equals(cmd)) {
            if (performGlobalAction(GLOBAL_ACTION_BACK)) done(out, "Back.");
            else fail(out, "Android declined Back.");
        } else if ("text".equals(cmd) && a.length() == 2) {
            AccessibilityNodeInfo field = root.findFocus(AccessibilityNodeInfo.FOCUS_INPUT);
            if (!matches(field) || field.isPassword() || !field.isEditable()) throw new Exception("Tap an editable field first.");
            Bundle b = new Bundle();
            b.putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, a.getString(1));
            if (field.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, b)) done(out, "Set the text. Check it with look.");
            else fail(out, "This field did not accept text.");
        } else if ("tap".equals(cmd) && a.length() == 3 || "swipe".equals(cmd) && a.length() == 5) {
            Rect area = new Rect();
            root.getBoundsInScreen(area);
            Path path = new Path();
            for (int i = 1; i < a.length(); i += 2) {
                int x = Integer.parseInt(a.getString(i)), y = Integer.parseInt(a.getString(i+1));
                if (!area.contains(x, y)) throw new Exception("Choose a point inside the app.");
                if (i == 1) path.moveTo(x, y); else path.lineTo(x, y);
            }
            GestureDescription gesture = new GestureDescription.Builder().addStroke(
                new GestureDescription.StrokeDescription(path, 0, a.length() == 3 ? 70 : 360)).build();
            if (!dispatchGesture(gesture, new GestureResultCallback() {
                public void onCompleted(GestureDescription g) { done(out, "Gesture finished. Check with look."); }
                public void onCancelled(GestureDescription g) { fail(out, "Gesture cancelled. Check the screen."); }
            }, ui)) fail(out, "Android declined this gesture.");
        } else throw new Exception("Run helm phone --help.");
    }

    private boolean hasPassword(AccessibilityNodeInfo node) {
        if (node.isPassword()) return true;
        for (int i = 0; i < node.getChildCount(); i++) {
            AccessibilityNodeInfo child = node.getChild(i);
            if (child != null && hasPassword(child)) return true;
        }
        return false;
    }
    private void describe(AccessibilityNodeInfo node, StringBuilder text) {
        if (text.length() > 50000) return;
        CharSequence label = node.getText();
        if (label == null) label = node.getContentDescription();
        if (node.isVisibleToUser() && (label != null || node.isClickable())) {
            Rect r = new Rect();
            node.getBoundsInScreen(r);
            text.append(r.centerX()).append(" ").append(r.centerY()).append("  ")
                .append(label == null ? "(button)" : label).append("\n");
        }
        for (int i = 0; i < node.getChildCount(); i++) {
            AccessibilityNodeInfo child = node.getChild(i);
            if (child != null) describe(child, text);
        }
    }
    private void capture(CompletableFuture<JSONObject> out) {
        takeScreenshot(Display.DEFAULT_DISPLAY, getMainExecutor(), new TakeScreenshotCallback() {
            public void onFailure(int code) { fail(out, "Android declined this screenshot."); }
            public void onSuccess(ScreenshotResult image) {
                try (HardwareBuffer buffer = image.getHardwareBuffer()) {
                    if (!running || !unlocked() || !matches(getRootInActiveWindow())) throw new Exception();
                    Bitmap hardware = Bitmap.wrapHardwareBuffer(buffer, image.getColorSpace());
                    Bitmap bitmap = hardware.copy(Bitmap.Config.ARGB_8888, false);
                    ByteArrayOutputStream bytes = new ByteArrayOutputStream();
                    bitmap.compress(Bitmap.CompressFormat.JPEG, 85, bytes);
                    bitmap.recycle();
                    out.complete(new JSONObject().put("image", Base64.encodeToString(bytes.toByteArray(), Base64.NO_WRAP)));
                } catch (Exception e) { fail(out, "Screen changed. Check the app."); }
            }
        });
    }
}
