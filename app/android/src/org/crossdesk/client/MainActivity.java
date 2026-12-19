package org.crossdesk.client;

import android.app.Activity;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.view.DisplayCutout;
import android.view.View;
import android.view.WindowInsets;
import android.view.WindowInsetsController;
import android.webkit.JavascriptInterface;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;

import java.io.IOException;
import java.util.Collections;

public final class MainActivity extends Activity {
    private static final String ASSET_HOST = "appassets.androidplatform.net";
    private WebView webView;
    private LanBridge lanBridge;
    private FrameLayout content;
    private boolean immersive;

    @Override public void onCreate(Bundle state) {
        super.onCreate(state);
        webView = new WebView(this);
        content = new FrameLayout(this);
        content.addView(webView, new FrameLayout.LayoutParams(-1, -1));
        content.setOnApplyWindowInsetsListener((view, insets) -> {
            if (immersive) {
                DisplayCutout cutout = Build.VERSION.SDK_INT >= 28 ? insets.getDisplayCutout() : null;
                view.setPadding(cutout == null ? 0 : cutout.getSafeInsetLeft(),
                    cutout == null ? 0 : cutout.getSafeInsetTop(),
                    cutout == null ? 0 : cutout.getSafeInsetRight(),
                    cutout == null ? 0 : cutout.getSafeInsetBottom());
            } else {
                view.setPadding(insets.getSystemWindowInsetLeft(), insets.getSystemWindowInsetTop(),
                    insets.getSystemWindowInsetRight(), insets.getSystemWindowInsetBottom());
            }
            return insets.consumeSystemWindowInsets();
        });
        setContentView(content);
        webView.getSettings().setJavaScriptEnabled(true);
        webView.getSettings().setDomStorageEnabled(true);
        webView.getSettings().setAllowFileAccess(false);
        webView.getSettings().setAllowContentAccess(false);
        webView.getSettings().setMixedContentMode(WebSettings.MIXED_CONTENT_ALWAYS_ALLOW);
        webView.setWebViewClient(new WebViewClient() {
            @Override public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                return !isAssetUrl(request.getUrl());
            }

            @Override public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                Uri uri = request.getUrl();
                if (isAssetUrl(uri)) {
                    String name = uri.getPath().substring(1);
                    String mime = name.endsWith(".js") ? "application/javascript"
                        : name.endsWith(".css") ? "text/css" : "text/html";
                    try {
                        return new WebResourceResponse(mime, "UTF-8", 200, "OK", Collections.emptyMap(), getAssets().open(name));
                    } catch (IOException ignored) {
                        return new WebResourceResponse("text/plain", "UTF-8", 404, "Not Found", Collections.emptyMap(), null);
                    }
                }
                return new WebResourceResponse("text/plain", "UTF-8", 403, "Forbidden", Collections.emptyMap(), null);
            }
        });
        webView.addJavascriptInterface(new DisplayControls(), "CrossDeskDisplay");
        webView.addJavascriptInterface(new CredentialStore(this), "CrossDeskVault");
        lanBridge = new LanBridge(this, webView);
        webView.addJavascriptInterface(lanBridge, "CrossDeskLan");
        webView.loadUrl("https://" + ASSET_HOST + "/index.html");
    }

    public final class DisplayControls {
        @JavascriptInterface
        public void setImmersive(boolean enabled) {
            runOnUiThread(() -> updateSystemBars(enabled));
        }
    }

    private void updateSystemBars(boolean enabled) {
        immersive = enabled;
        View decor = getWindow().getDecorView();
        if (Build.VERSION.SDK_INT >= 30) {
            WindowInsetsController controller = getWindow().getInsetsController();
            if (controller != null) {
                if (enabled) {
                    controller.setSystemBarsBehavior(WindowInsetsController.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE);
                    controller.hide(WindowInsets.Type.systemBars());
                } else {
                    controller.show(WindowInsets.Type.systemBars());
                }
            }
        } else {
            decor.setSystemUiVisibility(enabled ? View.SYSTEM_UI_FLAG_FULLSCREEN
                | View.SYSTEM_UI_FLAG_HIDE_NAVIGATION | View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY : 0);
        }
        content.requestApplyInsets();
    }

    @Override public void onBackPressed() {
        if (immersive) {
            updateSystemBars(false);
            webView.evaluateJavascript("window.dispatchEvent(new Event('crossdesk-exit-fullscreen'))", null);
            return;
        }
        super.onBackPressed();
    }

    private static boolean isAssetUrl(Uri uri) {
        if (!"https".equals(uri.getScheme()) || !ASSET_HOST.equals(uri.getHost())) return false;
        String path = uri.getPath();
        return path != null && (path.equals("/index.html") || path.matches("/assets/[A-Za-z0-9_.-]+"));
    }

    @Override protected void onDestroy() {
        lanBridge.destroy();
        webView.destroy();
        super.onDestroy();
    }
}
