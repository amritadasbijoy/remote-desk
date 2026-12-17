// Remote Desk for Android: opens the Remote Desk host page full screen.
package com.remotedesk.viewer;

import android.app.Activity;
import android.content.SharedPreferences;
import android.graphics.Bitmap;
import android.graphics.Color;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.text.InputType;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.view.WindowInsets;
import android.view.WindowInsetsController;
import android.view.WindowManager;
import android.view.inputmethod.EditorInfo;
import android.webkit.CookieManager;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.TextView;

public class MainActivity extends Activity {
    private SharedPreferences prefs;
    private WebView web;
    private LinearLayout setup, status;
    private EditText addressBox;
    private ProgressBar spinner;
    private TextView statusTitle, statusDetail;
    private LinearLayout statusButtons;
    private String url;          // the host page being shown
    private boolean failed;
    // The hub shows the list of computers. A direct address (Tailscale or Wi-Fi) can be typed instead.
    private static final String KEY = "hubAddress";

    @Override
    protected void onCreate(Bundle saved) {
        super.onCreate(saved);
        prefs = getPreferences(MODE_PRIVATE);

        FrameLayout root = new FrameLayout(this);
        root.setBackgroundColor(Color.BLACK);
        web = buildWebView();
        root.addView(web, new FrameLayout.LayoutParams(-1, -1));
        status = buildStatus();
        root.addView(status, new FrameLayout.LayoutParams(-1, -1));
        setup = buildSetup();
        root.addView(setup, new FrameLayout.LayoutParams(-1, -1));
        setContentView(root);

        String address = prefs.getString(KEY, getString(R.string.hub_address));
        if (hostUrl(address) == null) showSetup(address); else connect(address);
    }

    /** Turns what the user typed into a URL. A site name gets https; "100.1.2.3:8790" becomes "http://100.1.2.3:8790". */
    static String hostUrl(String text) {
        String s = text == null ? "" : text.trim();
        if (s.isEmpty()) return null;
        String low = s.toLowerCase();
        if (!low.startsWith("http://") && !low.startsWith("https://")) {
            String name = low.split("[:/]", 2)[0];
            boolean local = s.startsWith("[") || !name.contains(".") || name.endsWith(".local") || name.matches("[0-9.]+");
            s = (local ? "http://" : "https://") + s;
        }
        String host = Uri.parse(s).getHost();
        return host == null || host.isEmpty() ? null : s;
    }

    // ---------- screens ----------
    private void showSetup(String address) {
        fullScreen(false);
        web.setVisibility(View.INVISIBLE);
        status.setVisibility(View.GONE);
        setup.setVisibility(View.VISIBLE);
        addressBox.setText(address);
    }

    private void connect(String address) {
        url = hostUrl(address);
        if (url == null) return;
        prefs.edit().putString(KEY, address.trim()).apply();
        setup.setVisibility(View.GONE);
        web.setVisibility(View.VISIBLE);
        fullScreen(true);
        load();
    }

    private void load() {
        failed = false;
        showStatus("Connecting...", Uri.parse(url).getHost(), true);
        web.loadUrl(url);
    }

    private void showStatus(String title, String detail, boolean loading) {
        status.setVisibility(View.VISIBLE);
        status.setBackgroundColor(loading ? Color.TRANSPARENT : Color.BLACK);
        spinner.setVisibility(loading ? View.VISIBLE : View.GONE);
        statusButtons.setVisibility(loading ? View.GONE : View.VISIBLE);
        statusTitle.setText(title);
        statusDetail.setText(detail);
    }

    private void fullScreen(boolean on) {
        if (on) getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);   // keep the phone awake while viewing
        else getWindow().clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        if (Build.VERSION.SDK_INT >= 30) {
            WindowInsetsController c = getWindow().getInsetsController();
            if (c == null) return;
            if (on) {
                c.hide(WindowInsets.Type.systemBars());
                c.setSystemBarsBehavior(WindowInsetsController.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE);
            } else c.show(WindowInsets.Type.systemBars());
        } else {
            getWindow().getDecorView().setSystemUiVisibility(on
                    ? View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY | View.SYSTEM_UI_FLAG_FULLSCREEN | View.SYSTEM_UI_FLAG_HIDE_NAVIGATION
                    : 0);
        }
    }

    @Override
    public void onWindowFocusChanged(boolean hasFocus) {
        super.onWindowFocusChanged(hasFocus);
        if (hasFocus && setup.getVisibility() != View.VISIBLE) fullScreen(true);
    }

    @Override
    protected void onPause() {
        super.onPause();
        CookieManager.getInstance().flush();   // keep the login for next time
    }

    // ---------- views ----------
    private WebView buildWebView() {
        WebView v = new WebView(this);
        v.setBackgroundColor(Color.BLACK);
        v.setOverScrollMode(View.OVER_SCROLL_NEVER);
        WebSettings s = v.getSettings();
        s.setJavaScriptEnabled(true);          // the viewer page is all JavaScript
        s.setDomStorageEnabled(true);          // remembers the chosen screen
        s.setSupportZoom(false);               // the page does its own pinch zoom
        v.setWebViewClient(new WebViewClient() {
            @Override
            public void onPageStarted(WebView view, String u, Bitmap icon) { failed = false; }

            @Override
            public void onPageFinished(WebView view, String u) {
                if (!failed) status.setVisibility(View.GONE);
            }

            @Override
            public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
                if (!request.isForMainFrame()) return;
                failed = true;
                showStatus("Cannot connect", error.getDescription() + "\n" + url, false);
            }

            // Stay on the host page: other links are not opened inside the app.
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                // Allowed: the address the app was given (the hub) and a computer's own Tailscale address (*.ts.net).
                String host = request.getUrl().getHost();
                if (host == null) return true;
                host = host.toLowerCase();
                return !(host.equals(Uri.parse(url).getHost()) || host.endsWith(".ts.net"));
            }
        });
        return v;
    }

    private LinearLayout column() {
        LinearLayout box = new LinearLayout(this);
        box.setOrientation(LinearLayout.VERTICAL);
        box.setGravity(Gravity.CENTER);
        int pad = dp(24);
        box.setPadding(pad, pad, pad, pad);
        return box;
    }

    private TextView text(String s, float size, int color) {
        TextView t = new TextView(this);
        t.setText(s);
        t.setTextSize(size);
        t.setTextColor(color);
        t.setGravity(Gravity.CENTER);
        t.setPadding(0, dp(6), 0, dp(6));
        return t;
    }

    private LinearLayout buildSetup() {
        LinearLayout box = column();
        box.setBackgroundColor(Color.rgb(17, 19, 21));
        box.addView(text("Remote Desk", 24, Color.WHITE));
        box.addView(text("Address", 14, Color.LTGRAY));
        addressBox = new EditText(this);
        addressBox.setHint("https://your-hub.example.com");
        addressBox.setSingleLine(true);
        addressBox.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI);
        addressBox.setImeOptions(EditorInfo.IME_ACTION_GO);
        addressBox.setTextColor(Color.WHITE);
        addressBox.setHintTextColor(Color.GRAY);
        addressBox.setOnEditorActionListener((v, action, event) -> { connect(addressBox.getText().toString()); return true; });
        box.addView(addressBox, new LinearLayout.LayoutParams(-1, -2));
        Button go = new Button(this);
        go.setText("Connect");
        go.setOnClickListener(v -> connect(addressBox.getText().toString()));
        box.addView(go, new LinearLayout.LayoutParams(-1, -2));
        box.addView(text("Type your hub's address to see all your computers. Or type one computer's own address, like 100.1.2.3:8790 (needs Tailscale).", 13, Color.GRAY));
        return box;
    }

    private LinearLayout buildStatus() {
        LinearLayout box = column();
        spinner = new ProgressBar(this);
        box.addView(spinner, new LinearLayout.LayoutParams(-2, -2));
        statusTitle = text("", 18, Color.WHITE);
        statusDetail = text("", 13, Color.GRAY);
        box.addView(statusTitle);
        box.addView(statusDetail);
        statusButtons = new LinearLayout(this);
        statusButtons.setGravity(Gravity.CENTER);
        Button change = new Button(this);
        change.setText("Change address");
        change.setOnClickListener(v -> showSetup(prefs.getString(KEY, getString(R.string.hub_address))));
        Button retry = new Button(this);
        retry.setText("Retry");
        retry.setOnClickListener(v -> load());
        statusButtons.addView(change);
        statusButtons.addView(retry);
        box.addView(statusButtons, new ViewGroup.LayoutParams(-1, -2));
        return box;
    }

    private int dp(int v) { return Math.round(v * getResources().getDisplayMetrics().density); }
}
