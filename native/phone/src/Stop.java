package dev.helm.phone;

import android.content.*;

public final class Stop extends BroadcastReceiver {
    public void onReceive(Context context, Intent intent) {
        if (Control.active != null) Control.active.stopControl();
    }
}
