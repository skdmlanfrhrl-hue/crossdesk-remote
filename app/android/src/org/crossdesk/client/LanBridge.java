package org.crossdesk.client;

import android.content.Context;
import android.net.ConnectivityManager;
import android.net.LinkAddress;
import android.net.LinkProperties;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.net.nsd.NsdManager;
import android.net.nsd.NsdServiceInfo;
import android.net.wifi.WifiManager;
import android.os.Handler;
import android.os.Looper;
import android.util.Base64;
import android.webkit.JavascriptInterface;
import android.webkit.WebView;
import java.net.Inet4Address;
import java.net.InetAddress;
import java.net.URI;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.util.ArrayDeque;
import java.util.Collections;
import java.util.HashSet;
import java.util.Set;
import java.util.concurrent.atomic.AtomicReference;
import org.java_websocket.client.WebSocketClient;
import org.java_websocket.drafts.Draft_6455;
import org.java_websocket.handshake.ServerHandshake;
import org.json.JSONException;
import org.json.JSONObject;

public final class LanBridge {
    private static final String SERVICE = "_crossdesk._tcp.";
    private static final int MAX_FRAME_BYTES = 8 * 1024 * 1024;
    private final Handler ui = new Handler(Looper.getMainLooper());
    private final WebView web;
    private final NsdManager nsd;
    private final ConnectivityManager connectivity;
    private final WifiManager wifi;
    private Discovery discovery;
    private Peer ready;
    private volatile LocalSocket socket;
    private boolean destroyed;

    LanBridge(Context context, WebView web) {
        this.web = web;
        nsd = context.getSystemService(NsdManager.class);
        connectivity = context.getSystemService(ConnectivityManager.class);
        wifi = context.getApplicationContext().getSystemService(WifiManager.class);
    }

    private Network localNetwork() {
        Network network = connectivity.getActiveNetwork();
        if (network == null) return null;
        NetworkCapabilities capabilities = connectivity.getNetworkCapabilities(network);
        if (capabilities == null || (!capabilities.hasTransport(NetworkCapabilities.TRANSPORT_WIFI)
            && !capabilities.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET))) return null;
        return network;
    }

    @JavascriptInterface public boolean available() {
        return localNetwork() != null;
    }

    @JavascriptInterface public void discover(int id, String deviceId) {
        ui.post(() -> {
            stopDiscovery();
            ready = null;
            Network network = localNetwork();
            if (destroyed || network == null || deviceId == null || (!deviceId.isEmpty() && !deviceId.matches("[A-Za-z0-9_-]{1,80}"))) {
                emit(id, "not-found", "");
                return;
            }
            discovery = new Discovery(id, deviceId, network);
            discovery.start();
        });
    }

    @JavascriptInterface public void stopDiscovering(int id) {
        ui.post(() -> {
            if (discovery != null && discovery.id == id) stopDiscovery();
        });
    }

    @JavascriptInterface public void open(int id) {
        ui.post(() -> {
            Peer peer = ready;
            if (destroyed || peer == null || peer.id != id || !peer.network.equals(localNetwork())) {
                emit(id, "close", "");
                return;
            }
            ready = null;
            closeSocket();
            try {
                LocalSocket next = new LocalSocket(peer);
                socket = next;
                next.connect();
            } catch (Exception error) {
                closeSocket();
                emit(id, "close", "");
            }
        });
    }

    @JavascriptInterface public void send(int id, String message) {
        LocalSocket current = socket;
        if (current != null && current.id == id && current.isOpen() && message != null) {
            try { current.send(message); } catch (RuntimeException ignored) { }
        }
    }

    @JavascriptInterface public String takeFrame(int id) {
        LocalSocket current = socket;
        if (current == null || current.id != id) return null;
        byte[] bytes = current.frame.getAndSet(null);
        return bytes == null ? null : Base64.encodeToString(bytes, Base64.NO_WRAP);
    }

    @JavascriptInterface public void close(int id) {
        ui.post(() -> {
            if (ready != null && ready.id == id) ready = null;
            if (socket != null && socket.id == id) closeSocket();
        });
    }

    void destroy() {
        destroyed = true;
        stopDiscovery();
        closeSocket();
    }

    private void closeSocket() {
        LocalSocket current = socket;
        socket = null;
        if (current != null) current.close();
    }

    private void stopDiscovery() {
        Discovery old = discovery;
        discovery = null;
        if (old == null) return;
        try { nsd.stopServiceDiscovery(old); } catch (RuntimeException ignored) { }
        if (old.multicast != null && old.multicast.isHeld()) old.multicast.release();
    }

    private void emit(int id, String event, String payload) {
        ui.post(() -> {
            if (destroyed) return;
            try {
                JSONObject detail = new JSONObject();
                detail.put("id", id);
                detail.put("event", event);
                detail.put("payload", payload);
                web.evaluateJavascript("window.dispatchEvent(new CustomEvent('crossdesk-lan',{detail:"
                    + detail.toString() + "}))", null);
            } catch (JSONException ignored) { }
        });
    }

    private static final class Peer {
        final int id;
        final Network network;
        final InetAddress host;
        final int port;
        Peer(int id, Network network, InetAddress host, int port) {
            this.id = id;
            this.network = network;
            this.host = host;
            this.port = port;
        }
    }

    private final class Discovery implements NsdManager.DiscoveryListener {
        final int id;
        final String deviceId;
        final Network network;
        WifiManager.MulticastLock multicast;
        boolean resolving;
        final ArrayDeque<NsdServiceInfo> pending = new ArrayDeque<>();
        final Set<String> seen = new HashSet<>();

        Discovery(int id, String deviceId, Network network) {
            this.id = id;
            this.deviceId = deviceId;
            this.network = network;
        }

        void start() {
            try {
                if (wifi != null) {
                    multicast = wifi.createMulticastLock("CrossDesk discovery");
                    multicast.setReferenceCounted(false);
                    multicast.acquire();
                }
                nsd.discoverServices(SERVICE, NsdManager.PROTOCOL_DNS_SD, this);
            } catch (RuntimeException error) {
                unavailable();
            }
        }

        private void unavailable() {
            if (discovery != this) return;
            stopDiscovery();
            emit(id, "not-found", "");
        }

        @Override public void onServiceFound(NsdServiceInfo service) {
            String name = service.getServiceName();
            if (deviceId.isEmpty() ? !name.startsWith("CrossDesk-")
                : !name.equalsIgnoreCase("CrossDesk-" + deviceId)) return;
            ui.post(() -> {
                if (discovery != this || seen.size() >= 32 || !seen.add(name)) return;
                pending.add(service);
                resolveNext();
            });
        }

        private void resolveNext() {
            if (discovery != this || resolving || pending.isEmpty()) return;
            NsdServiceInfo service = pending.removeFirst();
            resolving = true;
            try {
                nsd.resolveService(service, new NsdManager.ResolveListener() {
                    @Override public void onResolveFailed(NsdServiceInfo info, int code) {
                        ui.post(() -> {
                            resolving = false;
                            if (code == NsdManager.FAILURE_ALREADY_ACTIVE && discovery == Discovery.this) {
                                pending.addFirst(service);
                                ui.postDelayed(Discovery.this::resolveNext, 200);
                            } else resolveNext();
                        });
                    }

                    @Override public void onServiceResolved(NsdServiceInfo info) {
                        ui.post(() -> {
                            resolving = false;
                            accept(info);
                            resolveNext();
                        });
                    }
                });
            } catch (RuntimeException error) {
                resolving = false;
                resolveNext();
            }
        }

        private void accept(NsdServiceInfo info) {
            if (discovery != this) return;
            byte[] advertisedId = info.getAttributes().get("device_id");
            LinkProperties properties = connectivity.getLinkProperties(network);
            int port = info.getPort();
            InetAddress host = info.getHost();
            boolean onLink = false;
            if (properties != null && host instanceof Inet4Address && host.isSiteLocalAddress()) {
                for (LinkAddress address : properties.getLinkAddresses()) {
                    if (address.getAddress() instanceof Inet4Address && sameSubnet(address, host)) {
                        onLink = true;
                        break;
                    }
                }
            }
            String resolvedId = advertisedId == null ? "" : new String(advertisedId, StandardCharsets.UTF_8);
            if (!resolvedId.matches("[A-Za-z0-9_-]{1,80}") || (!deviceId.isEmpty() && !deviceId.equals(resolvedId))
                || !onLink || port < 1 || port > 65535) {
                if (!deviceId.isEmpty()) unavailable();
                return;
            }
            if (deviceId.isEmpty()) {
                byte[] name = info.getAttributes().get("device_name");
                try {
                    JSONObject peer = new JSONObject();
                    peer.put("id", resolvedId);
                    peer.put("name", name == null ? resolvedId : new String(name, StandardCharsets.UTF_8));
                    emit(id, "nearby", peer.toString());
                } catch (JSONException ignored) { }
                return;
            }
            ready = new Peer(id, network, host, port);
            stopDiscovery();
            emit(id, "found", "");
        }

        @Override public void onDiscoveryStarted(String type) { }
        @Override public void onServiceLost(NsdServiceInfo service) { }
        @Override public void onDiscoveryStopped(String type) { }
        @Override public void onStartDiscoveryFailed(String type, int code) { ui.post(() -> unavailable()); }
        @Override public void onStopDiscoveryFailed(String type, int code) { }
    }

    private static boolean sameSubnet(LinkAddress local, InetAddress host) {
        byte[] address = local.getAddress().getAddress();
        byte[] remote = host.getAddress();
        int remaining = local.getPrefixLength();
        for (int i = 0; i < address.length && remaining > 0; i++, remaining -= 8) {
            int bits = Math.min(remaining, 8);
            if (((address[i] ^ remote[i]) & (0xff << (8 - bits))) != 0) return false;
        }
        return true;
    }

    private final class LocalSocket extends WebSocketClient {
        final int id;
        final AtomicReference<byte[]> frame = new AtomicReference<>();

        LocalSocket(Peer peer) {
            super(URI.create("ws://" + peer.host.getHostAddress() + ":" + peer.port),
                new Draft_6455(Collections.emptyList(), MAX_FRAME_BYTES), null, 2500);
            id = peer.id;
            setSocketFactory(peer.network.getSocketFactory());
        }

        @Override public void onOpen(ServerHandshake handshake) {
            if (socket == this) emit(id, "open", "");
        }

        @Override public void onMessage(String message) {
            if (socket == this && message.length() < MAX_FRAME_BYTES) emit(id, "message", message);
        }

        @Override public void onMessage(ByteBuffer data) {
            if (socket != this || data.remaining() < 2 || data.remaining() > MAX_FRAME_BYTES
                || data.get(data.position()) != (byte) 0xff || data.get(data.position() + 1) != (byte) 0xd8) return;
            byte[] bytes = new byte[data.remaining()];
            data.get(bytes);
            frame.set(bytes);
        }

        @Override public void onClose(int code, String reason, boolean remote) {
            frame.set(null);
            if (socket == this) emit(id, "close", "");
        }

        @Override public void onError(Exception error) {
            if (socket == this) emit(id, "close", "");
        }
    }
}
