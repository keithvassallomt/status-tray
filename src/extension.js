/**
 * Status Tray - Automatic system tray for StatusNotifierItem apps
 *
 * This extension automatically discovers and displays tray icons for any app
 * that uses the StatusNotifierItem (SNI) protocol with DBusMenu.
 *
 * Key D-Bus interfaces used:
 * - org.kde.StatusNotifierWatcher: Tracks registered tray items
 * - org.kde.StatusNotifierItem: Individual tray item properties (icon, tooltip, etc.)
 * - com.canonical.dbusmenu: Menu structure and actions
 *
 * Based on learnings from Status Kitchen (https://github.com/keithvassallomt/status-kitchen)
 * and AppIndicator extension (for robust D-Bus proxy handling)
 */

import Clutter from 'gi://Clutter';
import Cogl from 'gi://Cogl';
import GdkPixbuf from 'gi://GdkPixbuf';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as Config from 'resource:///org/gnome/shell/misc/config.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import { Extension } from 'resource:///org/gnome/shell/extensions/extension.js';

import {
    extractFlatpakAppId,
    findIconInTheme,
    isSandboxAppPath,
    isSymbolicIconFileName,
    precomputeThemeChain,
    readFlatpakAppPath,
    resetThemeChain,
    resolveIconFile,
} from './iconLookup.js';

const DEBUG = false;
// Window within which a second press counts as a double click, for the
// 'activate-double' click action. Clutter no longer exposes a click count on
// events, so this is tracked manually.
const DOUBLE_CLICK_INTERVAL_MS = 400;
// Clutter.ClickGesture and LongPressGesture arrived in GNOME 49. Before that,
// TrayItem tells taps from long presses itself, using the long-press duration
// those gestures default to.
const HAS_TOUCH_GESTURES = !!Clutter.LongPressGesture;
const LONG_PRESS_MS = 500;
// Activate waits on the activation token call, so an app that never answers
// it must not hold up the click for D-Bus's default 25 seconds.
const ACTIVATION_TOKEN_TIMEOUT_MS = 1000;
// Shortest time between the icon refreshes an app's NewIcon signals cause.
const NEW_ICON_INTERVAL_MS = 200;
const FALLBACK_ICON_NAME = 'image-loading-symbolic';
const PIXMAPS_FORMAT = Cogl.PixelFormat.ARGB_8888;
// IconPixmap's D-Bus type. Some apps answer Get for a property they don't
// have with an empty string instead of an error (Proton VPN does), and
// n_children() on anything but a container aborts gnome-shell (#32), so
// check the type before reading a pixmap.
const PIXMAPS_TYPE = 'a(iiay)';
const OVERFLOW_PREVIEW_LIMIT = 4;
const OVERFLOW_PREVIEW_SIZE = 18;
const OVERFLOW_PREVIEW_SOLO_ICON_SIZE = 16;
const OVERFLOW_PREVIEW_GRID_ICON_SIZE = 11;
const OVERFLOW_PREVIEW_STACK_ICON_SIZE = 13;
// Monochrome preview halo: the background-coloured outline drawn behind each
// glyph so overlapping silhouettes separate. The halo actor is this many px
// larger than its glyph, inset by half that to stay centred.
const OVERFLOW_PREVIEW_HALO_MARGIN = 4;
const OVERFLOW_PREVIEW_HALO_INSET = 2;
// Icon strip: how long it takes to slide out or scroll to an icon, and how
// much of an icon slot peeks out, fading, at an edge with more icons past it.
const STRIP_ANIMATION_TIME = 200;
const STRIP_PEEK_FRACTION = 0.5;

function debug(msg) {
    if (DEBUG) {
        console.log(`[StatusTray] ${msg}`);
    }
}

// True when a call failed because its owner's teardown cancelled it. The
// callback should then do nothing more, since what it would touch is gone.
function isCancelled(e) {
    return e instanceof GLib.Error &&
        e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED);
}

// SNI D-Bus interface XML — helps Gio.DBusProxy handle broken implementations
const SNI_INTERFACE_XML = `
<node>
  <interface name="org.kde.StatusNotifierItem">
    <property name="Category" type="s" access="read"/>
    <property name="Id" type="s" access="read"/>
    <property name="Title" type="s" access="read"/>
    <property name="Status" type="s" access="read"/>
    <property name="WindowId" type="i" access="read"/>
    <property name="IconThemePath" type="s" access="read"/>
    <property name="Menu" type="o" access="read"/>
    <property name="ItemIsMenu" type="b" access="read"/>
    <property name="IconName" type="s" access="read"/>
    <property name="IconPixmap" type="a(iiay)" access="read"/>
    <property name="OverlayIconName" type="s" access="read"/>
    <property name="OverlayIconPixmap" type="a(iiay)" access="read"/>
    <property name="AttentionIconName" type="s" access="read"/>
    <property name="AttentionIconPixmap" type="a(iiay)" access="read"/>
    <property name="AttentionMovieName" type="s" access="read"/>
    <property name="ToolTip" type="(sa(iiay)ss)" access="read"/>
    <method name="ContextMenu">
      <arg name="x" type="i" direction="in"/>
      <arg name="y" type="i" direction="in"/>
    </method>
    <method name="ProvideXdgActivationToken">
      <arg name="token" type="s" direction="in"/>
    </method>
    <method name="Activate">
      <arg name="x" type="i" direction="in"/>
      <arg name="y" type="i" direction="in"/>
    </method>
    <method name="SecondaryActivate">
      <arg name="x" type="i" direction="in"/>
      <arg name="y" type="i" direction="in"/>
    </method>
    <method name="Scroll">
      <arg name="delta" type="i" direction="in"/>
      <arg name="orientation" type="s" direction="in"/>
    </method>
  </interface>
</node>
`;

const SNW_INTERFACE_XML = `
<node>
  <interface name="org.kde.StatusNotifierWatcher">
    <method name="RegisterStatusNotifierItem">
      <arg name="service" type="s" direction="in"/>
    </method>
    <method name="RegisterStatusNotifierHost">
      <arg name="service" type="s" direction="in"/>
    </method>
    <property name="RegisteredStatusNotifierItems" type="as" access="read"/>
    <property name="IsStatusNotifierHostRegistered" type="b" access="read"/>
    <property name="ProtocolVersion" type="i" access="read"/>
    <signal name="StatusNotifierItemRegistered">
      <arg type="s"/>
    </signal>
    <signal name="StatusNotifierItemUnregistered">
      <arg type="s"/>
    </signal>
    <signal name="StatusNotifierHostRegistered"/>
    <signal name="StatusNotifierHostUnregistered"/>
  </interface>
</node>
`;

const WATCHER_BUS_NAME = 'org.kde.StatusNotifierWatcher';
const WATCHER_OBJECT_PATH = '/StatusNotifierWatcher';
const DEFAULT_ITEM_OBJECT_PATH = '/StatusNotifierItem';

// Probes run while the login storm is still settling, so allow more than a
// quiet round trip before writing a connection off as having no item.
const SNI_PROBE_TIMEOUT_MS = 3000;

// Sweeps for items that appeared before we owned the watcher name.
// gnome-session launches autostart apps before extensions are enabled, so a
// cold-starting app can export its item well after we are up.
const SNI_RESCAN_DELAYS_MS = [5000, 30000];

// D-Bus well-known name grammar: elements use [A-Za-z0-9_-]. Hyphens are
// required for canonical SNI names like `org.kde.StatusNotifierItem-PID-ID`.
const BUS_ADDRESS_REGEX = /^[a-zA-Z_-][a-zA-Z0-9_-]*(\.[a-zA-Z_-][a-zA-Z0-9_-]*)+$/;

let _sniInterfaceInfo = null;
function getSNIInterfaceInfo() {
    if (!_sniInterfaceInfo) {
        const nodeInfo = Gio.DBusNodeInfo.new_for_xml(SNI_INTERFACE_XML);
        _sniInterfaceInfo = nodeInfo.lookup_interface('org.kde.StatusNotifierItem');
    }
    return _sniInterfaceInfo;
}

// GNOME's light top bar text colour, for when a button's own can't be read.
const LIGHT_PANEL_FOREGROUND = [0x22 / 255, 0x22 / 255, 0x26 / 255];

// The text colour the shell theme gives a panel button, as [r, g, b] in 0-1.
// Null while the button is off the stage and has no theme node to read.
function readPanelForeground(button) {
    if (!button.get_stage())
        return null;
    const fg = button.get_theme_node().get_foreground_color();
    return [fg.red / 255, fg.green / 255, fg.blue / 255];
}

// Whether a panel button sits on a dark panel, judged from the text colour the
// shell theme gives it. The color-scheme setting is no guide: GNOME only loads
// its light shell stylesheet for 'prefer-light', so 'default' keeps a dark top
// bar, and GNOME Classic and custom themes pick their own panel colours.
function readPanelDark(button) {
    const fg = readPanelForeground(button);
    if (!fg)
        return null;
    return 0.299 * fg[0] + 0.587 * fg[1] + 0.114 * fg[2] > 0.5;
}

function isPanelDark(button, settings) {
    return readPanelDark(button) ?? settings.get_boolean('panel-dark');
}

function makeTintEffect([r, g, b]) {
    // ColorizeEffect takes a Clutter.Color on GNOME 46; Clutter.Color was
    // removed in 47 in favour of Cogl.Color.
    let color;
    if (Clutter.Color) {
        color = Clutter.Color.new(
            Math.round(r * 255), Math.round(g * 255), Math.round(b * 255), 255);
    } else {
        color = new Cogl.Color();
        color.init_from_4f(r, g, b, 1.0);
    }
    const colorize = new Clutter.ColorizeEffect();
    colorize.set_tint(color);
    return colorize;
}

// Carries the monochrome treatment over to a light panel. Desaturation and
// brightness/contrast leave a light glyph on dark surroundings, which suits a
// dark panel, but they can't make a light pixel darker than a dark one. This
// inverts lightness so the glyph comes out dark, landing on glyph_color (the
// panel's text colour, or the tint) rather than black; whatever colour is left
// in the icon keeps its hue. It works on premultiplied colour, so transparent
// pixels stay transparent. Shell.InvertLightnessEffect doesn't, and paints
// them white.
const LIGHT_PANEL_DECLARATIONS = 'uniform vec3 glyph_color;';
const LIGHT_PANEL_CODE =
    'float lightness = dot (cogl_color_out.rgb, vec3 (0.299, 0.587, 0.114));\n' +
    'cogl_color_out.rgb += cogl_color_out.a - lightness * (2.0 - glyph_color);\n';

// GNOME 51 removed Shell.GLSLEffect in favour of Clutter.ShaderEffect, which
// takes its GLSL as a Cogl.Snippet and sets uniforms by name. The older
// Clutter.ShaderEffect wants a whole GLSL program instead, so 46 to 50 keep
// Shell.GLSLEffect.
const LightPanelEffect = Shell.GLSLEffect
    ? GObject.registerClass(
    class StatusTrayLightPanelEffect extends Shell.GLSLEffect {
        _init(glyphColor) {
            super._init();
            this.set_uniform_float(this.get_uniform_location('glyph_color'), 3, glyphColor);
        }

        vfunc_build_pipeline() {
            // Shell.SnippetHook on GNOME 46 and 47, Cogl.SnippetHook from 48.
            this.add_glsl_snippet(Shell.SnippetHook?.FRAGMENT ?? Cogl.SnippetHook.FRAGMENT,
                LIGHT_PANEL_DECLARATIONS, LIGHT_PANEL_CODE, false);
        }
    })
    : GObject.registerClass(
    class StatusTrayLightPanelEffect extends Clutter.ShaderEffect {
        _init(glyphColor) {
            super._init();
            this.set_uniform_float('glyph_color', 3, glyphColor);
        }

        vfunc_get_static_snippet() {
            // Passed as post code rather than set_replace(), so it runs after
            // the default fragment code as before.
            return Cogl.Snippet.new(Cogl.SnippetHook.FRAGMENT,
                LIGHT_PANEL_DECLARATIONS, LIGHT_PANEL_CODE);
        }
    });

// Keep the last-known answer in settings, as the fallback for when
// readPanelDark has none and for the preferences window, which runs outside
// the shell and can't read its theme. The overview gives the panel light text
// over its dark backdrop, which would flip this on every overview toggle in
// light mode, so only the resting panel is published.
function publishPanelDark(settings, dark) {
    if (Main.panel.has_style_pseudo_class('overview'))
        return;
    if (settings.get_boolean('panel-dark') !== dark)
        settings.set_boolean('panel-dark', dark);
}

// A shell stylesheet swap or the overview can change the panel's colours,
// restyling every panel button. Records the text colour `button` now has and
// returns whether it changed, so the caller can re-apply its effects.
function panelForegroundChanged(button, settings) {
    const fg = readPanelForeground(button)?.join();
    if (!fg || fg === button._panelForeground)
        return false;
    button._panelForeground = fg;
    publishPanelDark(settings, readPanelDark(button));
    return true;
}

function isSymbolicIconFile(gicon) {
    return gicon instanceof Gio.FileIcon &&
        isSymbolicIconFileName(gicon.get_file().get_basename());
}

// "_File" -> "File", "__File" -> "_File"
function stripMnemonics(label) {
    if (!label) return '';
    return label.replace(/__/g, '\x00').replace(/_/g, '').replace(/\x00/g, '_');
}

// Normalize a ToolTip title for use as a stable app ID.
// Strips dynamic suffixes like " | Room Name" or " — Channel" that
// Electron apps (e.g. Element) append based on current state.
function cleanAppName(name) {
    if (!name) return null;

    let cleaned = name
        .replace(/\s*[-–—]\s*(Synced|Syncing|Paused|Error|Offline|Online|Connected|Disconnected).*$/i, '')
        .replace(/\s*\([^)]*\)\s*$/, '')
        .trim();

    cleaned = cleaned
        .replace(/[_-]+/g, ' ')
        .replace(/\b\w/g, c => c.toUpperCase());

    return cleaned || null;
}

function normalizeToolTipId(toolTipTitle) {
    for (const sep of [' | ', ' — ', ' - ']) {
        const idx = toolTipTitle.indexOf(sep);
        if (idx > 0) {
            toolTipTitle = toolTipTitle.substring(0, idx);
            break;
        }
    }
    // Strip trailing bracketed/parenthesised counts e.g. "Element [1]", "App (3)"
    toolTipTitle = toolTipTitle.replace(/\s*[\[(]\d+[\])]\s*$/, '').trim();
    return toolTipTitle;
}

function _applyIconPadding(button, settings) {
    const pad = settings.get_int('icon-padding') / 2;
    button.set_style(`-natural-hpadding: ${pad}px; -minimum-hpadding: ${pad}px;`);
    // PanelMenu.ButtonBox caches -natural/-minimum-hpadding on style-change but
    // never queues a relayout, so a live padding change isn't reflected until
    // some other relayout happens. Force one so the gap updates immediately.
    button.queue_relayout();
}

const TrayItem = GObject.registerClass({
    Signals: {
        'appid-resolved': { param_types: [GObject.TYPE_STRING] },
        'display-changed': {},
        'passive-changed': {},
    },
}, class TrayItem extends PanelMenu.Button {
    _init(busName, objectPath, settings) {
        const itemId = this._extractId(busName, objectPath);
        super._init(0.5, `StatusTray-${itemId}`);

        this._busName = busName;
        this._objectPath = objectPath;
        this._menuPath = null;
        this._iconThemePath = null;
        this._settings = settings;
        this._proxy = null;
        this._cancellable = new Gio.Cancellable();
        this._clickTimeoutId = 0;
        // Where the touch being tracked began, on GNOME 48 and earlier; see
        // _trackTouch.
        this._touchOrigin = null;
        this._longPressTimeoutId = 0;
        // Cleared once the app turns out not to implement
        // ProvideXdgActivationToken, so later clicks go straight to Activate.
        this._supportsActivationToken = true;

        // Preliminary ID; updated later with SNI Id/ToolTip when available
        this._appId = this._extractId(busName, objectPath);

        this._signalIds = [];

        this._tempFilePath = null;
        this._fallbackOverrideIcon = null;
        // Hidden like a Passive item until the app first answers a property
        // read and, if it has a menu, that menu has loaded once. The panel
        // then never shows an item with only the placeholder icon, or one
        // whose first click only gets the placeholder menu.
        this._isPassive = true;
        this._status = null;
        this._menuLoading = false;
        // Host location of a Flatpak app's /app; see _resolveFlatpakAppPath.
        this._flatpakAppPath = null;

        // Bumped whenever an icon refresh starts.  Async icon fetches capture
        // it and drop their reply if a newer refresh has begun since, so a
        // late answer can't overwrite the current icon.
        this._iconSerial = 0;
        // See _queueIconFetch.
        this._iconFetchTimeoutId = 0;
        this._iconFetchQueued = false;

        this._icon = new St.Icon({
            style_class: 'system-status-icon status-tray-icon',
            icon_name: FALLBACK_ICON_NAME,
        });
        this.add_child(this._icon);

        this.add_style_class_name('status-tray-button');
        _applyIconPadding(this, this._settings);

        this._panelForeground = null;

        // PanelMenu.Button toggles its menu from a Clutter.ClickGesture that
        // recognises on press, independently of vfunc_event — returning
        // EVENT_STOP can't suppress it. Disable it and drive every click from
        // vfunc_event below so the configured action is the only behaviour.
        this._clickGesture?.set_enabled(false);

        if (HAS_TOUCH_GESTURES)
            this._addTouchGestures();

        this._initProxy();
        this._resolveFlatpakAppPath();

        // GNOME Shell won't open an empty menu, so add a placeholder
        this._loadingItem = new PopupMenu.PopupMenuItem('Loading...', {
            reactive: false,
            style_class: 'popup-inactive-menu-item',
        });
        this.menu.addMenuItem(this._loadingItem);

        this._focusOnOpen = false;

        this._menuOpenStateId = this.menu.connect('open-state-changed', (menu, isOpen) => {
            debug(`Menu open-state-changed: isOpen=${isOpen}, busName=${this._busName}`);
            if (isOpen)
                this._loadMenu();
            else
                this._focusOnOpen = false;
        });

        debug(`Created TrayItem for ${busName} at ${objectPath}`);
    }

    _extractId(busName, objectPath) {
        const pathParts = objectPath.split('/').filter(p => p.length > 0);
        if (pathParts.length > 0) {
            const lastPart = pathParts[pathParts.length - 1];
            if (lastPart !== 'StatusNotifierItem' && lastPart !== 'item') {
                return lastPart;
            }
        }
        return busName;
    }

    async _initProxy() {
        // Subscribe before the proxy reads the app's properties. GDBus matches
        // a signal to subscribers as it arrives, so subscribing after the read
        // would miss a NewIcon sent in between, and the item would keep its
        // old icon until the app changed it again (#39).
        this._subscribeToSignals();

        try {
            this._proxy = new Gio.DBusProxy({
                g_connection: Gio.DBus.session,
                g_name: this._busName,
                g_object_path: this._objectPath,
                g_interface_name: 'org.kde.StatusNotifierItem',
                g_interface_info: getSNIInterfaceInfo(),
                g_flags: Gio.DBusProxyFlags.GET_INVALIDATED_PROPERTIES,
            });

            await new Promise((resolve, reject) => {
                this._proxy.init_async(GLib.PRIORITY_DEFAULT, this._cancellable, (proxy, result) => {
                    try {
                        proxy.init_finish(result);
                        resolve();
                    } catch (e) {
                        reject(e);
                    }
                });
            });

            debug(`Proxy initialized for ${this._busName}`);

            this._proxyPropertiesChangedId = this._proxy.connect('g-properties-changed', (proxy, changed, invalidated) => {
                const props = Object.keys(changed.deep_unpack());
                debug(`Properties changed for ${this._busName}: ${props.join(', ')}`);

                let displayMayHaveChanged = false;

                // Title/ToolTip may arrive after init_async (Electron apps
                // often populate them slightly late). Re-run appId resolution
                // so any user-set title alias picks up the new display name.
                if (props.includes('Title') || props.includes('ToolTip')) {
                    const prevAppId = this._appId;
                    this._resolveAppId();
                    if (this._appId !== prevAppId)
                        this._updateIcon();
                    displayMayHaveChanged = true;
                }

                if (props.includes('Status')) {
                    const statusVariant = this._proxy.get_cached_property('Status');
                    if (statusVariant)
                        this._applyStatus(statusVariant.deep_unpack());
                }

                if (props.some(p => p.startsWith('Icon'))) {
                    // If the user locked the override, ignore property changes
                    let locked = false;
                    try {
                        const lockApps = this._settings.get_strv('icon-lock-overrides');
                        if (lockApps.includes(this._appId)) {
                            debug(`Ignoring Icon property change for ${this._appId}: override is locked`);
                            locked = true;
                        }
                    } catch (e) {
                        // Key may not exist in older schema versions
                    }
                    if (!locked) {
                        this._updateIcon();
                        displayMayHaveChanged = true;
                    }
                }

                if (displayMayHaveChanged)
                    this.emit('display-changed');
            });

            this._fetchPropertiesFromProxy();

        } catch (e) {
            // destroy() cancels an init that is still waiting on the app.
            // Falling back then would start reads on the dead item that no
            // cancellable can stop, since destroy() has already dropped it.
            if (isCancelled(e))
                return;
            debug(`Failed to initialize proxy for ${this._busName}: ${e.message}`);
            this._connectToSNIFallback();
        }
    }

    // A Flatpak app can name its IconThemePath (or an absolute IconName) under
    // its sandbox's /app, which the host can't see. Find where that /app lives
    // on the host so the icon search can follow it, and redo the icon if it
    // was waiting on this.
    async _resolveFlatpakAppPath() {
        const appPath = await readFlatpakAppPath(this._busName, this._cancellable);
        if (!appPath || !this._cancellable || this._cancellable.is_cancelled())
            return;

        this._flatpakAppPath = appPath;
        const iconName = this._proxy?.get_cached_property('IconName')?.deep_unpack();
        if (isSandboxAppPath(this._iconThemePath) || isSandboxAppPath(iconName)) {
            debug(`Flatpak /app for ${this._busName} is ${appPath}, refreshing icon`);
            this._updateIcon();
        }
    }

    _fetchPropertiesFromProxy() {
        const iconThemePath = this._proxy.get_cached_property('IconThemePath');
        if (iconThemePath) {
            this._iconThemePath = iconThemePath.deep_unpack();
            debug(`Got IconThemePath from proxy: ${this._iconThemePath}`);
        }

        const menuPath = this._proxy.get_cached_property('Menu');
        if (menuPath) {
            this._menuPath = menuPath.deep_unpack();
            debug(`Got Menu path from proxy: ${this._menuPath}`);
            this._menuLoading = true;
            this._fetchMenuLayout(this.menu, true);
        }

        // Resolve app ID using priority order:
        // 1. SNI Id (stable across sessions, unless generic chrome_status_icon_*)
        // 2. Flatpak app ID from IconThemePath
        // 3. ToolTip title (fallback for Electron apps with generic SNI Ids)
        // 4. Keep existing fallback from object path
        this._resolveAppId();

        this._updateIcon();

        // An unanswered GetAll doesn't fail the proxy's init, it only leaves
        // the property cache empty. Ask for Status on its own instead.
        if (!this._proxy.get_cached_property_names()?.length) {
            this._fetchStatusDirect();
            return;
        }

        // Per SNI spec, Passive items should not be shown. Some apps (Ubuntu's
        // update-notifier in particular) sit at Passive between events and
        // expect the host to hide them until they go Active/NeedsAttention.
        // An app that answered but has no Status is shown.
        const status = this._proxy.get_cached_property('Status')?.deep_unpack();
        this._applyStatus(status ?? 'Active');
    }

    _computeDisplayName() {
        let title = null;
        let toolTipTitle = null;
        let id = null;
        try {
            title = this._proxy.get_cached_property('Title')?.deep_unpack() ?? null;
        } catch (_e) { /* ignore */ }
        try {
            const toolTipVariant = this._proxy.get_cached_property('ToolTip');
            if (toolTipVariant) {
                const toolTip = toolTipVariant.deep_unpack();
                if (toolTip && toolTip.length >= 3)
                    toolTipTitle = toolTip[2];
            }
        } catch (_e) { /* ignore */ }
        try {
            id = this._proxy.get_cached_property('Id')?.deep_unpack() ?? null;
        } catch (_e) { /* ignore */ }

        if (title && title.length > 0)
            return cleanAppName(title);
        if (toolTipTitle && toolTipTitle.length > 0)
            return cleanAppName(normalizeToolTipId(toolTipTitle));
        if (id && id.length > 0 && !id.startsWith('chrome_status_icon_'))
            return cleanAppName(id);
        return null;
    }

    _resolveAppId() {
        const oldAppId = this._appId;
        let newAppId = null;

        // Try SNI Id first (stable across sessions for most apps)
        const idVariant = this._proxy.get_cached_property('Id');
        if (idVariant) {
            const sniId = idVariant.deep_unpack();
            if (sniId && sniId.length > 0 && !sniId.startsWith(':') && !sniId.startsWith('chrome_status_icon_')) {
                newAppId = sniId;
                debug(`Got app ID from SNI Id: ${newAppId}`);
            }
        }

        // Try Flatpak app ID from IconThemePath
        if (!newAppId && this._iconThemePath) {
            const flatpakId = extractFlatpakAppId(this._iconThemePath);
            if (flatpakId) {
                newAppId = flatpakId;
                debug(`Got app ID from Flatpak IconThemePath: ${newAppId}`);
            }
        }

        // Try ToolTip title as fallback (useful for Electron apps with generic SNI Ids)
        if (!newAppId) {
            const toolTipVariant = this._proxy.get_cached_property('ToolTip');
            if (toolTipVariant) {
                try {
                    const toolTip = toolTipVariant.deep_unpack();
                    // ToolTip is (sa(iiay)ss): icon_name, icon_pixmap, title, description
                    if (toolTip && toolTip.length >= 3 && toolTip[2] && toolTip[2].length > 0) {
                        newAppId = normalizeToolTipId(toolTip[2]);
                        debug(`Got app ID from ToolTip title: ${newAppId}`);
                    }
                } catch (e) {
                    debug(`Failed to parse ToolTip: ${e.message}`);
                }
            }
        }

        // User-opted alias: if the computed display name matches a title-alias
        // entry, that wins over the SNI-derived appId. This handles apps that
        // randomize their SNI Id on every launch (e.g. Karing).
        const displayName = this._computeDisplayName();
        if (displayName && this._settings) {
            try {
                const aliases = this._settings.get_value('title-aliases').deep_unpack();
                if (aliases[displayName]) {
                    newAppId = aliases[displayName];
                    debug(`Using title alias for "${displayName}": ${newAppId}`);
                }
            } catch (e) {
                debug(`Failed to read title-aliases: ${e.message}`);
            }
        }

        if (newAppId && newAppId !== oldAppId) {
            this._appId = newAppId;
            debug(`Updated appId from ${oldAppId} to ${this._appId}`);
            this.emit('appid-resolved', this._appId);
        }
    }

    // Re-read the user's icon override for the current appId. Returns the
    // icon to apply outright, or null when there is none or it is marked
    // fallback-only — in which case _fallbackOverrideIcon holds it for the
    // paths that run out of app-supplied icons.
    _refreshOverrideState() {
        this._fallbackOverrideIcon = null;

        if (!this._settings)
            return null;

        try {
            const overrides = this._settings.get_value('icon-overrides').deep_unpack();
            const overrideIcon = overrides[this._appId];
            if (!overrideIcon)
                return null;

            let isFallbackOnly = false;
            try {
                const fallbackApps = this._settings.get_strv('icon-fallback-overrides');
                isFallbackOnly = fallbackApps.includes(this._appId);
            } catch (e) {
                // Key may not exist in older schema versions
            }

            if (isFallbackOnly) {
                this._fallbackOverrideIcon = overrideIcon;
                debug(`Fallback override stored for ${this._appId}: ${overrideIcon}`);
                return null;
            }

            return overrideIcon;
        } catch (e) {
            debug(`Failed to check icon overrides: ${e.message}`);
            return null;
        }
    }

    _updateIcon() {
        debug(`_updateIcon called for ${this._busName}`);

        this._iconSerial++;
        this._usingOverrideIcon = false;

        const overrideIcon = this._refreshOverrideState();
        if (overrideIcon) {
            debug(`Using icon override for ${this._appId}: ${overrideIcon}`);
            this._usingOverrideIcon = true;
            this._replaceIcon(overrideIcon);
            this._applySymbolicStyle();
            return;
        }

        if (!this._proxy) {
            if (this._fallbackOverrideIcon) {
                debug(`No proxy, using fallback override for ${this._appId}`);
                this._setIcon(this._fallbackOverrideIcon);
                return;
            }
            debug(`No proxy available for ${this._busName}, skipping icon update`);
            return;
        }

        const iconNameVariant = this._proxy.get_cached_property('IconName');
        debug(`IconName variant: ${iconNameVariant}`);
        if (iconNameVariant) {
            const iconName = iconNameVariant.deep_unpack();
            debug(`Unpacked IconName: "${iconName}"`);
            if (iconName && iconName.length > 0) {
                debug(`Got IconName from proxy: ${iconName}, calling _setIcon`);
                try {
                    this._setIcon(iconName);
                } catch (e) {
                    debug(`Error in _setIcon: ${e.message}\n${e.stack}`);
                }
                return;
            }
        }

        // No IconName available - use fallback override if set
        if (this._fallbackOverrideIcon) {
            debug(`No IconName, using fallback override for ${this._appId}`);
            this._setIcon(this._fallbackOverrideIcon);
            return;
        }

        const iconPixmapVariant = this._proxy.get_cached_property('IconPixmap');
        if (iconPixmapVariant) {
            debug(`Got IconPixmap from proxy, processing...`);
            this._setIconFromPixmap(iconPixmapVariant);
            return;
        }

        debug(`No cached icon properties for ${this._busName}, trying direct fetch`);
        this._fetchIconDirect();
    }

    // Nextcloud sends NewIcon over a hundred times a second while it syncs,
    // faster than the icon can be looked up, and a lookup for every signal
    // froze the shell (#46). Signals that arrive within NEW_ICON_INTERVAL_MS
    // of a refresh share the next one, so the last icon sent still shows.
    _queueIconFetch() {
        if (this._iconFetchTimeoutId) {
            this._iconFetchQueued = true;
            return;
        }

        this._fetchIconDirect();
        this._iconFetchTimeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT,
            NEW_ICON_INTERVAL_MS, () => {
                this._iconFetchTimeoutId = 0;
                if (this._iconFetchQueued) {
                    this._iconFetchQueued = false;
                    this._queueIconFetch();
                }
                return GLib.SOURCE_REMOVE;
            });
    }

    _clearIconFetchTimeout() {
        if (this._iconFetchTimeoutId) {
            GLib.source_remove(this._iconFetchTimeoutId);
            this._iconFetchTimeoutId = 0;
        }
    }

    _fetchIconDirect() {
        // Reached from the NewIcon signal as well as from initial setup. A
        // user-set override outranks whatever the app just published, so
        // re-apply it here rather than refetching the app's own icon —
        // otherwise the override is dropped every time the app changes its
        // icon, which Dropbox does on each sync state change. Also refreshes
        // _fallbackOverrideIcon for the fetch paths below.
        const overrideIcon = this._refreshOverrideState();
        if (overrideIcon) {
            if (!this._usingOverrideIcon) {
                debug(`Override active for ${this._appId}, skipping direct icon fetch`);
                this._updateIcon();
            } else {
                debug(`Override already applied for ${this._appId}, ignoring icon change`);
            }
            return;
        }

        this._iconSerial++;
        const bus = Gio.DBus.session;

        bus.call(
            this._busName,
            this._objectPath,
            'org.freedesktop.DBus.Properties',
            'Get',
            new GLib.Variant('(ss)', ['org.kde.StatusNotifierItem', 'IconThemePath']),
            new GLib.VariantType('(v)'),
            Gio.DBusCallFlags.NONE,
            -1,
            this._cancellable,
            (conn, result) => {
                try {
                    const reply = conn.call_finish(result);
                    const [variant] = reply.deep_unpack();
                    this._iconThemePath = variant.deep_unpack();
                    if (this._iconThemePath) {
                        debug(`Got IconThemePath (direct): ${this._iconThemePath}`);
                    }
                } catch (e) {
                    if (isCancelled(e))
                        return;
                    // IconThemePath is optional
                    if (!e.message.includes('No such property'))
                        debug(`IconThemePath fetch issue: ${e.message}`);
                }

                this._fetchIconNameDirect();
            }
        );
    }

    _fetchIconNameDirect() {
        const bus = Gio.DBus.session;

        bus.call(
            this._busName,
            this._objectPath,
            'org.freedesktop.DBus.Properties',
            'Get',
            new GLib.Variant('(ss)', ['org.kde.StatusNotifierItem', 'IconName']),
            new GLib.VariantType('(v)'),
            Gio.DBusCallFlags.NONE,
            -1,
            this._cancellable,
            (conn, result) => {
                try {
                    const reply = conn.call_finish(result);
                    const [variant] = reply.deep_unpack();
                    const iconName = variant.deep_unpack();
                    this._cacheIconProperty('IconName', variant);

                    if (iconName && iconName.length > 0) {
                        debug(`Got IconName (direct): ${iconName}`);
                        this._setIcon(iconName, false);
                    } else if (this._fallbackOverrideIcon) {
                        debug(`No IconName (direct), using fallback override for ${this._appId}`);
                        this._setIcon(this._fallbackOverrideIcon, false);
                    } else {
                        debug(`IconName is empty for ${this._busName}, trying IconPixmap`);
                        this._fetchIconPixmapDirect();
                    }
                } catch (e) {
                    if (isCancelled(e))
                        return;
                    debug(`Failed to get IconName: ${e}`);
                    if (this._fallbackOverrideIcon) {
                        this._setIcon(this._fallbackOverrideIcon, false);
                    } else {
                        this._fetchIconPixmapDirect();
                    }
                }
            }
        );
    }

    _fetchIconPixmapDirect() {
        const bus = Gio.DBus.session;

        bus.call(
            this._busName,
            this._objectPath,
            'org.freedesktop.DBus.Properties',
            'Get',
            new GLib.Variant('(ss)', ['org.kde.StatusNotifierItem', 'IconPixmap']),
            new GLib.VariantType('(v)'),
            Gio.DBusCallFlags.NONE,
            -1,
            this._cancellable,
            (conn, result) => {
                try {
                    const reply = conn.call_finish(result);
                    const [variant] = reply.deep_unpack();
                    this._cacheIconProperty('IconPixmap', variant);
                    this._setIconFromPixmap(variant);
                } catch (e) {
                    if (!isCancelled(e))
                        debug(`Failed to get IconPixmap: ${e}`);
                }
            }
        );
    }

    // The proxy's cache only follows PropertiesChanged, while apps announce
    // a new icon with NewIcon and leave it to be read again. Store what that
    // read returned, or the next _updateIcon draws the old icon from the
    // cache, as it does when an override is removed.
    _cacheIconProperty(name, variant) {
        // set_cached_property refuses a value of the wrong type with a
        // warning, and some apps answer IconPixmap with an empty string.
        const { signature } = getSNIInterfaceInfo().lookup_property(name);
        if (variant.get_type_string() === signature)
            this._proxy?.set_cached_property(name, variant);
    }

    // Render the app-supplied IconPixmap, falling back to iconName if there
    // is no usable one.  skipThemeSearch says findIconInTheme has already
    // missed on this name; allowCachedPixmap is cleared by the direct-fetch
    // path, where the proxy's cache is the thing being distrusted.
    _fetchIconPixmapWithFallback(iconName, skipThemeSearch = false, allowCachedPixmap = true) {
        // Prefer the proxy's cached IconPixmap: the D-Bus round-trip below
        // lands a frame or more later and leaves the panel slot blank until
        // it does, which is the flicker the NewIcon handler already avoids.
        const cached = allowCachedPixmap && this._proxy
            ? this._proxy.get_cached_property('IconPixmap')
            : null;
        if (cached && cached.get_type_string() === PIXMAPS_TYPE && cached.n_children() > 0) {
            debug(`Using cached IconPixmap for: ${iconName}`);
            if (this._setIconFromPixmap(cached))
                return;
            debug(`Cached IconPixmap unusable, falling back for: ${iconName}`);
            this._setIconFromThemeFile(iconName, skipThemeSearch);
            return;
        }

        const serial = this._iconSerial;
        const bus = Gio.DBus.session;

        bus.call(
            this._busName,
            this._objectPath,
            'org.freedesktop.DBus.Properties',
            'Get',
            new GLib.Variant('(ss)', ['org.kde.StatusNotifierItem', 'IconPixmap']),
            new GLib.VariantType('(v)'),
            Gio.DBusCallFlags.NONE,
            -1,
            this._cancellable,
            (conn, result) => {
                // A newer icon refresh started while this was in flight (a
                // NewIcon signal, or the user applying an override) — its
                // result is the current one, so drop this reply.
                if (this._iconSerial !== serial) {
                    debug(`Discarding stale IconPixmap reply for: ${iconName}`);
                    return;
                }

                try {
                    const reply = conn.call_finish(result);
                    const [variant] = reply.deep_unpack();
                    this._cacheIconProperty('IconPixmap', variant);

                    if (this._setIconFromPixmap(variant))
                        return;

                    debug(`No usable IconPixmap, falling back for: ${iconName}`);
                    this._setIconFromThemeFile(iconName, skipThemeSearch);
                } catch (e) {
                    if (isCancelled(e))
                        return;
                    debug(`IconPixmap fetch failed: ${e.message}`);
                    debug(`Falling back for: ${iconName}`);
                    this._setIconFromThemeFile(iconName, skipThemeSearch);
                }
            }
        );
    }

    _subscribeToSignals() {
        const bus = Gio.DBus.session;

        const newIconId = bus.signal_subscribe(
            this._busName,
            'org.kde.StatusNotifierItem',
            'NewIcon',
            this._objectPath,
            null,
            Gio.DBusSignalFlags.NONE,
            () => {
                debug(`NewIcon signal for ${this._busName}`);

                // If the user locked the override, ignore the app's icon change
                try {
                    const lockApps = this._settings.get_strv('icon-lock-overrides');
                    if (lockApps.includes(this._appId)) {
                        debug(`Ignoring NewIcon for ${this._appId}: override is locked`);
                        return;
                    }
                } catch (e) {
                    // Key may not exist in older schema versions
                }

                // Refetch icon directly from D-Bus rather than invalidating
                // the proxy cache first — invalidating causes _updateIcon to
                // see empty cache and take the slow async path, which creates
                // a visible blank frame between the old and new icon.
                this._queueIconFetch();
            }
        );
        this._signalIds.push(newIconId);

        const newStatusId = bus.signal_subscribe(
            this._busName,
            'org.kde.StatusNotifierItem',
            'NewStatus',
            this._objectPath,
            null,
            Gio.DBusSignalFlags.NONE,
            (conn, sender, path, iface, signal, params) => {
                const [status] = params.deep_unpack();
                debug(`NewStatus signal for ${this._busName}: ${status}`);
                // Until the first status read lands, applying this could show
                // the item ahead of its icon and menu, and that read could
                // then replace it with an older answer. Asking again puts the
                // newest answer last.
                if (this._status === null) {
                    this._fetchStatusDirect();
                    return;
                }
                this._applyStatus(status);
            }
        );
        this._signalIds.push(newStatusId);

        const nameWatchId = bus.signal_subscribe(
            'org.freedesktop.DBus',
            'org.freedesktop.DBus',
            'NameOwnerChanged',
            '/org/freedesktop/DBus',
            this._busName,
            Gio.DBusSignalFlags.NONE,
            (conn, sender, path, iface, signal, params) => {
                const [name, oldOwner, newOwner] = params.deep_unpack();
                if (newOwner === '') {
                    debug(`Bus name ${this._busName} disappeared`);
                }
            }
        );
        this._signalIds.push(nameWatchId);
    }

    _connectToSNIFallback() {
        debug(`Using fallback D-Bus calls for ${this._busName}`);
        this._fetchIdDirect();
        this._fetchIconDirect();
        this._fetchMenuPathDirect();
        this._fetchStatusDirect();
    }

    // The no-proxy fallback path resolves the appId only after the icon
    // fetch has already started, so an override keyed on the real appId was
    // never applied. Re-run the icon update once the appId is known — but
    // only when there is an override to apply, so we don't bump the icon
    // serial and discard an in-flight pixmap reply for no reason.
    _applyOverrideForResolvedAppId() {
        if (this._refreshOverrideState())
            this._updateIcon();
    }

    _fetchIdDirect() {
        const bus = Gio.DBus.session;

        // Fetch ToolTip first (highest priority for Electron apps)
        bus.call(
            this._busName,
            this._objectPath,
            'org.freedesktop.DBus.Properties',
            'Get',
            new GLib.Variant('(ss)', ['org.kde.StatusNotifierItem', 'ToolTip']),
            new GLib.VariantType('(v)'),
            Gio.DBusCallFlags.NONE,
            -1,
            this._cancellable,
            (conn, result) => {
                try {
                    const reply = conn.call_finish(result);
                    const [variant] = reply.deep_unpack();
                    const toolTip = variant.deep_unpack();
                    // ToolTip is (sa(iiay)ss): icon_name, icon_pixmap, title, description
                    if (toolTip && toolTip.length >= 3 && toolTip[2] && toolTip[2].length > 0) {
                        const oldAppId = this._appId;
                        this._appId = normalizeToolTipId(toolTip[2]);
                        debug(`Updated appId from ${oldAppId} to ${this._appId} (from ToolTip, fallback)`);
                        this.emit('appid-resolved', this._appId);
                        this._applyOverrideForResolvedAppId();
                        return; // ToolTip found, no need to try other sources
                    }
                } catch (e) {
                    if (isCancelled(e))
                        return;
                    debug(`Failed to get ToolTip (fallback): ${e.message}`);
                }
                // ToolTip not available, try IconThemePath for Flatpak ID
                this._fetchIdFromIconThemePathDirect();
            }
        );
    }

    _fetchIdFromIconThemePathDirect() {
        const bus = Gio.DBus.session;

        bus.call(
            this._busName,
            this._objectPath,
            'org.freedesktop.DBus.Properties',
            'Get',
            new GLib.Variant('(ss)', ['org.kde.StatusNotifierItem', 'IconThemePath']),
            new GLib.VariantType('(v)'),
            Gio.DBusCallFlags.NONE,
            -1,
            this._cancellable,
            (conn, result) => {
                try {
                    const reply = conn.call_finish(result);
                    const [variant] = reply.deep_unpack();
                    const iconThemePath = variant.deep_unpack();
                    if (iconThemePath) {
                        this._iconThemePath = iconThemePath;
                        const flatpakId = extractFlatpakAppId(iconThemePath);
                        if (flatpakId) {
                            const oldAppId = this._appId;
                            this._appId = flatpakId;
                            debug(`Updated appId from ${oldAppId} to ${this._appId} (from Flatpak path, fallback)`);
                            this.emit('appid-resolved', this._appId);
                            this._applyOverrideForResolvedAppId();
                            return;
                        }
                    }
                } catch (e) {
                    if (isCancelled(e))
                        return;
                    debug(`Failed to get IconThemePath (fallback): ${e.message}`);
                }
                // No Flatpak ID, try SNI Id as last resort
                this._fetchSniIdDirect();
            }
        );
    }

    _fetchSniIdDirect() {
        const bus = Gio.DBus.session;

        bus.call(
            this._busName,
            this._objectPath,
            'org.freedesktop.DBus.Properties',
            'Get',
            new GLib.Variant('(ss)', ['org.kde.StatusNotifierItem', 'Id']),
            new GLib.VariantType('(v)'),
            Gio.DBusCallFlags.NONE,
            -1,
            this._cancellable,
            (conn, result) => {
                try {
                    const reply = conn.call_finish(result);
                    const [variant] = reply.deep_unpack();
                    const sniId = variant.deep_unpack();
                    if (sniId && sniId.length > 0 && !sniId.startsWith(':') && !sniId.startsWith('chrome_status_icon_')) {
                        const oldAppId = this._appId;
                        this._appId = sniId;
                        debug(`Updated appId from ${oldAppId} to ${this._appId} (from SNI Id, fallback)`);
                        this.emit('appid-resolved', this._appId);
                        this._applyOverrideForResolvedAppId();
                    }
                } catch (e) {
                    if (!isCancelled(e))
                        debug(`Failed to get SNI Id: ${e.message}`);
                }
            }
        );
    }

    _fetchMenuPathDirect() {
        const bus = Gio.DBus.session;

        bus.call(
            this._busName,
            this._objectPath,
            'org.freedesktop.DBus.Properties',
            'Get',
            new GLib.Variant('(ss)', ['org.kde.StatusNotifierItem', 'Menu']),
            new GLib.VariantType('(v)'),
            Gio.DBusCallFlags.NONE,
            -1,
            this._cancellable,
            (conn, result) => {
                try {
                    const reply = conn.call_finish(result);
                    const [variant] = reply.deep_unpack();
                    const menuPath = variant.deep_unpack();

                    if (typeof menuPath === 'string') {
                        this._menuPath = menuPath;
                    } else if (menuPath && menuPath.toString) {
                        this._menuPath = menuPath.toString();
                    }

                    debug(`Got Menu path (direct): ${this._menuPath}`);
                } catch (e) {
                    if (isCancelled(e))
                        return;
                    debug(`Failed to get Menu path: ${e}`);
                    this._menuPath = '/MenuBar';
                }
            }
        );
    }

    // On failure the item stays hidden; see _isPassive in _init.
    _fetchStatusDirect() {
        const bus = Gio.DBus.session;

        bus.call(
            this._busName,
            this._objectPath,
            'org.freedesktop.DBus.Properties',
            'Get',
            new GLib.Variant('(ss)', ['org.kde.StatusNotifierItem', 'Status']),
            new GLib.VariantType('(v)'),
            Gio.DBusCallFlags.NONE,
            -1,
            this._cancellable,
            (conn, result) => {
                try {
                    const reply = conn.call_finish(result);
                    const [variant] = reply.deep_unpack();
                    this._applyStatus(variant.deep_unpack());
                } catch (e) {
                    if (!isCancelled(e))
                        debug(`Failed to get Status: ${e.message}`);
                }
            }
        );
    }

    _applyStatus(status) {
        this._status = status;
        this._updatePassive();
    }

    _updatePassive() {
        const passive = this._status === null || this._status === 'Passive' ||
            this._menuLoading;
        if (passive === this._isPassive)
            return;
        this._isPassive = passive;
        const container = this.container;
        if (passive)
            container.hide();
        else
            container.show();
        this.emit('passive-changed');
    }

    // allowCachedPixmap is cleared by callers that reached us after a NewIcon
    // signal, where the proxy's property cache may still hold the old icon.
    _setIcon(iconName, allowCachedPixmap = true) {
        debug(`_setIcon called with: ${iconName}, themePath: ${this._iconThemePath}`);

        // The file search is shared with preferences (iconLookup.js), so the
        // app list and the effect preview find the same icon as the panel.
        const iconPath = resolveIconFile(iconName, this._iconThemePath,
            St.Settings.get().gtk_icon_theme, this._flatpakAppPath);
        if (iconPath) {
            debug(`Using icon file: ${iconPath}`);
            const file = Gio.File.new_for_path(iconPath);
            this._icon.set_gicon(new Gio.FileIcon({ file }));
            this._clearIconExcept('gicon');
            this._applySymbolicStyle();
            return;
        }

        if (this._iconThemePath && this._iconThemePath.length > 0) {
            debug(`IconThemePath inaccessible (possibly sandboxed), trying IconPixmap`);
            this._fetchIconPixmapWithFallback(iconName, false, allowCachedPixmap);
            return;
        }

        // A non-empty IconName is not necessarily resolvable in the host
        // icon theme. Prefer the app-provided pixmap in that case instead
        // of leaving an allocated but blank panel slot.  findIconInTheme
        // has already missed here, so the fallback must not repeat it.
        debug(`Icon not found in theme, trying IconPixmap: ${iconName}`);
        this._fetchIconPixmapWithFallback(iconName, true, allowCachedPixmap);
    }

    // Clear icon properties that are NOT the active rendering source.
    // This prevents ghost artifacts from previous icon modes without
    // causing a blank frame by clearing the active source first.
    _clearIconExcept(activeSource) {
        if (activeSource !== 'gicon')
            this._icon.gicon = null;
        if (activeSource !== 'icon_name')
            this._icon.icon_name = null;
    }

    // Destroy and recreate the St.Icon widget to guarantee a clean state.
    // Necessary when switching from pixmap (St.ImageContent) to a named icon,
    // as residual widget state can prevent the new icon from rendering.
    _replaceIcon(iconNameOrPath) {
        this._icon.destroy();
        if (iconNameOrPath.startsWith('/')) {
            const file = Gio.File.new_for_path(iconNameOrPath);
            this._icon = new St.Icon({
                style_class: 'system-status-icon status-tray-icon',
                gicon: new Gio.FileIcon({ file }),
            });
        } else {
            this._icon = new St.Icon({
                style_class: 'system-status-icon status-tray-icon',
                icon_name: iconNameOrPath,
            });
        }
        this.add_child(this._icon);
    }

    // Last-resort icon setter: tries to load the icon file directly from
    // the theme directory, bypassing the GTK icon theme engine.  Falls back
    // to set_icon_name() if the file isn't found on disk.  Callers that have
    // already run findIconInTheme on this name pass skipThemeSearch to avoid
    // repeating a search that is certain to miss.
    _setIconFromThemeFile(iconName, skipThemeSearch = false) {
        const iconPath = skipThemeSearch
            ? null
            : findIconInTheme(iconName, St.Settings.get().gtk_icon_theme);
        if (iconPath) {
            debug(`Fallback: using icon file from theme: ${iconPath}`);
            const file = Gio.File.new_for_path(iconPath);
            this._icon.set_gicon(new Gio.FileIcon({ file }));
            this._clearIconExcept('gicon');
        } else {
            // True last resort: a bare set_icon_name has been observed to
            // allocate the panel slot but render no glyph (icon-mode
            // 'original'), so we only reach it once everything else has failed.
            debug(`Fallback: icon ${iconName} not found on disk, using icon_name`);
            this._icon.set_icon_name(iconName);
            this._clearIconExcept('icon_name');
        }
        this._applySymbolicStyle();
    }

    vfunc_style_changed() {
        super.vfunc_style_changed();
        if (panelForegroundChanged(this, this._settings))
            this._applySymbolicStyle();
    }

    _applySymbolicStyle(targetIcon = this._icon, iconSize = this._settings.get_int('icon-size'), forceMode = null) {
        const iconName = this._icon.icon_name;
        const isSymbolicIcon = iconName && iconName.endsWith('-symbolic');
        // Only force regular style when we loaded a file via gicon — this
        // prevents St from re-interpreting the raster/SVG as symbolic.
        // When using icon_name (GTK theme lookup), let St.Icon decide so it
        // can fall back to -symbolic variants for icons like battery-full.
        const usingGicon = this._icon.gicon != null;
        let iconStyleCss;
        if (isSymbolicIcon)
            iconStyleCss = ' -st-icon-style: symbolic;';
        else if (usingGicon)
            iconStyleCss = ' -st-icon-style: regular;';
        else
            iconStyleCss = '';

        const isPanelIcon = targetIcon === this._icon;
        // forceMode lets the overflow preview pick 'symbolic'/'original'
        // explicitly; everything else inherits the global icon-mode.
        const iconMode = forceMode ?? this._settings.get_string('icon-mode');
        if (iconMode !== 'symbolic') {
            targetIcon.clear_effects();
            targetIcon.set_style(`icon-size: ${iconSize}px;${iconStyleCss}`);
            if (isPanelIcon)
                this.emit('display-changed');
            return;
        }

        const dark = isPanelDark(this, this._settings);

        // The same defaults suit either panel: a light one differs only by
        // the LightPanelEffect added below.
        let desaturation = 1.0;
        let brightness = -0.25;
        let contrast = 0.6;
        let useTint = false;
        let tintColor = [1.0, 1.0, 1.0];  // White default

        try {
            const effectOverrides = this._settings.get_value('icon-effect-overrides').deep_unpack();
            const overrideJson = effectOverrides[this._appId];
            if (overrideJson) {
                const override = JSON.parse(overrideJson);
                if (override.desaturation !== undefined) desaturation = override.desaturation;
                if (override.brightness !== undefined) brightness = override.brightness;
                if (override.contrast !== undefined) contrast = override.contrast;
                if (override.useTint !== undefined) useTint = override.useTint;
                if (override.tintColor !== undefined) tintColor = override.tintColor;
            }
        } catch (e) {
            debug(`Failed to parse effect override for ${this._appId}: ${e.message}`);
        }

        const tint = useTint && tintColor ? tintColor : null;
        // Effects in the order they should run. Clutter runs the most recently
        // added effect first, so they're added in reverse below.
        const effects = [];
        let colorCss = '';

        if (isSymbolicIcon || isSymbolicIconFile(this._icon.gicon)) {
            // Symbolic icons (e.g. shield-symbolic) are already monochrome,
            // and St paints them in the style's `color`: the panel's text
            // colour, or the tint. Desaturation and brightness/contrast are
            // designed for full-colour icons and would only dim or hide them.
            // Most icons arrive as files rather than names, so check the file
            // too.
            if (tint)
                colorCss = ` color: rgb(${tint.map(c => Math.round(c * 255)).join(', ')});`;
        } else {
            if (desaturation > 0)
                effects.push(['desaturate', new Clutter.DesaturateEffect({ factor: desaturation })]);

            const bc = new Clutter.BrightnessContrastEffect();
            bc.set_contrast_full(contrast, contrast, contrast);
            bc.set_brightness_full(brightness, brightness, brightness);
            effects.push(['brightness', bc]);

            if (!dark) {
                const glyph = tint ?? readPanelForeground(this) ?? LIGHT_PANEL_FOREGROUND;
                effects.push(['light-panel', new LightPanelEffect(glyph)]);
            } else if (tint) {
                effects.push(['tint', makeTintEffect(tint)]);
            }
        }

        targetIcon.clear_effects();
        for (const [name, effect] of effects.reverse())
            targetIcon.add_effect_with_name(name, effect);

        targetIcon.set_style(`icon-size: ${iconSize}px;${iconStyleCss}${colorCss}`);
        if (isPanelIcon)
            this.emit('display-changed');
    }

    _applyIconSize() {
        // Every icon source, pixmaps included, resizes via the icon-size CSS
        // that _applySymbolicStyle sets, so there's no need to re-look-up the
        // icon (see _refreshIcons' stale-path note).
        this._applySymbolicStyle();
    }

    // Returns whether an icon was actually rendered — fallback callers need
    // to know, so they can try something else rather than leave a blank slot.
    _setIconFromPixmap(pixmapVariant) {
        try {
            let pixmaps;
            if (pixmapVariant instanceof GLib.Variant) {
                const type = pixmapVariant.get_type_string();
                if (type !== PIXMAPS_TYPE) {
                    debug(`IconPixmap for ${this._busName} is ${type}, not ${PIXMAPS_TYPE}`);
                    return false;
                }

                const numChildren = pixmapVariant.n_children();
                if (numChildren === 0) {
                    debug(`Empty IconPixmap for ${this._busName}`);
                    return false;
                }

                pixmaps = [];
                for (let i = 0; i < numChildren; i++) {
                    const child = pixmapVariant.get_child_value(i);
                    const width = child.get_child_value(0).get_int32();
                    const height = child.get_child_value(1).get_int32();
                    const data = child.get_child_value(2).get_data_as_bytes();
                    pixmaps.push({ width, height, data });
                }
            } else {
                pixmaps = pixmapVariant;
                if (!pixmaps || pixmaps.length === 0) {
                    debug(`No IconPixmap data for ${this._busName}`);
                    return false;
                }
            }

            let bestPixmap = pixmaps[0];
            let bestSize = bestPixmap.width ?? bestPixmap[0];
            const targetSize = 22;

            for (const pixmap of pixmaps) {
                const width = pixmap.width ?? pixmap[0];
                if (width >= 16 && width <= 48) {
                    if (Math.abs(width - targetSize) < Math.abs(bestSize - targetSize)) {
                        bestPixmap = pixmap;
                        bestSize = width;
                    }
                }
            }

            const width = bestPixmap.width ?? bestPixmap[0];
            const height = bestPixmap.height ?? bestPixmap[1];
            const pixelData = bestPixmap.data ?? bestPixmap[2];
            const rowStride = width * 4;

            debug(`Using IconPixmap ${width}x${height} for ${this._busName}`);

            try {
                const imageContent = new St.ImageContent({
                    preferred_width: width,
                    preferred_height: height,
                });

                let pixelBytes;
                if (pixelData instanceof GLib.Bytes) {
                    pixelBytes = pixelData;
                } else if (pixelData.get_data_as_bytes) {
                    pixelBytes = pixelData.get_data_as_bytes();
                } else {
                    pixelBytes = GLib.Bytes.new(pixelData);
                }

                // Check if we need to pass cogl context (GNOME 48+)
                const mutterBackend = global.stage?.context?.get_backend?.();
                if (imageContent.set_bytes.length === 6 && mutterBackend?.get_cogl_context) {
                    imageContent.set_bytes(
                        mutterBackend.get_cogl_context(),
                        pixelBytes,
                        PIXMAPS_FORMAT,
                        width,
                        height,
                        rowStride
                    );
                } else {
                    imageContent.set_bytes(
                        pixelBytes,
                        PIXMAPS_FORMAT,
                        width,
                        height,
                        rowStride
                    );
                }

                // St.ImageContent is a GIcon, so hand it over as one and let
                // St.Icon size it like every themed icon. Setting it as the
                // actor's content instead needs an explicit width, which
                // overrides the panel's .system-status-icon padding and leaves
                // pixmap icons in a slot 12px narrower than the rest (#29).
                this._icon.set_gicon(imageContent);
                this._clearIconExcept('gicon');

                this._applySymbolicStyle();
                debug(`Set IconPixmap via St.ImageContent for ${this._busName}`);
                return true;

            } catch (stError) {
                debug(`St.ImageContent failed, falling back to temp file: ${stError.message}`);
            }

            const pixelDataArray = pixelData instanceof GLib.Bytes
                ? new Uint8Array(pixelData.get_data())
                : (pixelData.get_data_as_bytes
                    ? new Uint8Array(pixelData.get_data_as_bytes().get_data())
                    : pixelData);

            const rgbaData = this._argbToRgba(pixelDataArray, width, height);

            const pixbuf = GdkPixbuf.Pixbuf.new_from_bytes(
                rgbaData,
                GdkPixbuf.Colorspace.RGB,
                true,
                8,
                width,
                height,
                rowStride
            );

            const tempPath = GLib.build_filenamev([
                GLib.get_tmp_dir(),
                `status-tray-${this._busName.replace(/[^a-zA-Z0-9]/g, '_')}.png`
            ]);
            pixbuf.savev(tempPath, 'png', [], []);

            this._tempFilePath = tempPath;

            const file = Gio.File.new_for_path(tempPath);
            const gicon = new Gio.FileIcon({ file });
            this._icon.set_gicon(gicon);
            this._clearIconExcept('gicon');
            this._applySymbolicStyle();

            debug(`IconPixmap saved to ${tempPath} (fallback)`);
            return true;

        } catch (e) {
            debug(`Failed to set IconPixmap: ${e.message}`);
            return false;
        }
    }

    // IconPixmap ARGB (big-endian) -> GdkPixbuf RGBA
    _argbToRgba(argbData, width, height) {
        const pixels = width * height;
        const rgba = new Uint8Array(pixels * 4);

        for (let i = 0; i < pixels; i++) {
            const srcOffset = i * 4;
            const dstOffset = i * 4;

            const a = argbData[srcOffset];
            const r = argbData[srcOffset + 1];
            const g = argbData[srcOffset + 2];
            const b = argbData[srcOffset + 3];

            rgba[dstOffset] = r;
            rgba[dstOffset + 1] = g;
            rgba[dstOffset + 2] = b;
            rgba[dstOffset + 3] = a;
        }

        return GLib.Bytes.new(rgba);
    }

    _loadMenu(targetMenu = this.menu) {
        debug(`_loadMenu called for ${this._busName}, menuPath=${this._menuPath}`);

        if (!this._menuPath) {
            debug(`No menu path for ${this._busName}`);
            return;
        }

        const bus = Gio.DBus.session;

        // IMPORTANT: Call AboutToShow first to trigger visibility updates
        // Without this, items like "Pause sync" and "Resume sync" may both show
        // See dev/discovermenu.md for details
        debug(`Calling AboutToShow on ${this._busName} ${this._menuPath}`);
        bus.call(
            this._busName,
            this._menuPath,
            'com.canonical.dbusmenu',
            'AboutToShow',
            new GLib.Variant('(i)', [0]),
            new GLib.VariantType('(b)'),
            Gio.DBusCallFlags.NONE,
            -1,
            this._cancellable,
            (conn, result) => {
                try {
                    conn.call_finish(result);
                    debug(`AboutToShow succeeded for ${this._busName}`);
                } catch (e) {
                    if (isCancelled(e))
                        return;
                    debug(`AboutToShow failed (may be ok): ${e}`);
                }

                this._fetchMenuLayout(targetMenu);
            }
        );
    }

    // preload is the load the item waits on before it first shows. It skips
    // AboutToShow, since nothing is being shown yet.
    _fetchMenuLayout(targetMenu = this.menu, preload = false) {
        debug(`_fetchMenuLayout called for ${this._busName}`);
        const bus = Gio.DBus.session;

        // GetLayout(parentId, recursionDepth, propertyNames) -> (revision, layout)
        // parentId: 0 = root
        // recursionDepth: -1 = all
        // propertyNames: empty array = all properties
        debug(`Calling GetLayout on ${this._busName} ${this._menuPath}`);
        bus.call(
            this._busName,
            this._menuPath,
            'com.canonical.dbusmenu',
            'GetLayout',
            new GLib.Variant('(iias)', [0, -1, []]),
            new GLib.VariantType('(u(ia{sv}av))'),
            Gio.DBusCallFlags.NONE,
            -1,
            this._cancellable,
            (conn, result) => {
                try {
                    const reply = conn.call_finish(result);
                    const [revision, layout] = reply.deep_unpack();
                    debug(`Got menu layout, revision ${revision}`);
                    // Some apps fill their menu only on AboutToShow. GNOME
                    // won't open an empty menu, so a preload that finds no
                    // items keeps the placeholder for the first open to replace.
                    const [, , children] = layout;
                    // Rebuilding an unchanged menu while it is open makes it
                    // flash and resize, which is what hovering from icon to
                    // icon mostly does. Skip the rebuild when the layout is
                    // identical to the one the menu was last built from.
                    const layoutVariant = reply.get_child_value(1);
                    const unchanged = targetMenu._statusTrayLayout?.equal(layoutVariant);
                    if (unchanged) {
                        debug(`Menu layout unchanged for ${this._busName}, keeping items`);
                    } else if (!preload || children.length > 0) {
                        targetMenu.removeAll();
                        this._buildMenuFromLayout(layout, targetMenu);
                        targetMenu._statusTrayLayout = layoutVariant;
                    }
                    if (this._focusOnOpen && targetMenu === this.menu) {
                        this._focusOnOpen = false;
                        // Kept items still have the focus toggleMenuWithKeyFocus
                        // gave them, which the user may have moved on since.
                        if (!unchanged)
                            this.menu.actor.navigate_focus(null, St.DirectionType.TAB_FORWARD, false);
                    }
                } catch (e) {
                    // A build that threw may have left the menu half built.
                    targetMenu._statusTrayLayout = null;
                    debug(`Failed to get menu layout: ${e}`);
                }

                // The item shows whether or not its menu loaded, unless
                // destroy() has run, which also clears the cancellable.
                if (preload && this._cancellable) {
                    this._menuLoading = false;
                    this._updatePassive();
                }
            }
        );
    }

    _buildMenuFromLayout(layout, targetMenu = this.menu) {
        const [rootId, rootProps, children] = layout;

        if (!children || children.length === 0) {
            debug('Menu has no items');
            return;
        }

        this._lastMenuItemType = null;

        for (const childVariant of children) {
            const child = childVariant.deep_unpack();
            this._addMenuItem(child, targetMenu);
        }
    }

    _addMenuItem(item, targetMenu = this.menu) {
        const [itemId, properties, children] = item;

        const rawLabel = properties['label']?.deep_unpack() || '';
        const label = stripMnemonics(rawLabel);
        const visible = properties['visible']?.deep_unpack() ?? true;
        const enabled = properties['enabled']?.deep_unpack() ?? true;
        const type = properties['type']?.deep_unpack() || '';
        const childrenDisplay = properties['children-display']?.deep_unpack() || '';

        if (!visible) {
            debug(`Skipping invisible item: ${label} (id=${itemId})`);
            return;
        }

        if (label === '' && itemId === 0) {
            if (children && children.length > 0) {
                for (const childVariant of children) {
                    const child = childVariant.deep_unpack();
                    this._addMenuItem(child, targetMenu);
                }
            }
            return;
        }

        if (type === 'separator' || label === '') {
            if (this._lastMenuItemType === 'separator') {
                debug(`Skipping consecutive separator (id=${itemId})`);
                return;
            }
            targetMenu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
            this._lastMenuItemType = 'separator';
            return;
        }

        if (childrenDisplay === 'submenu' && children && children.length > 0) {
            const wantIcon = this._menuItemHasIcon(properties);
            const subMenu = new PopupMenu.PopupSubMenuMenuItem(label, wantIcon);
            if (wantIcon)
                this._applyMenuItemIcon(properties, subMenu.icon);
            if (!enabled) {
                subMenu.setSensitive(false);
            }

            // Scope the "only one submenu open at a time" tracking to the
            // immediate containing menu. Without this, PopupSubMenuMenuItem's
            // _subMenuOpenStateChanged walks to the outermost menu and closes
            // whatever sibling submenu is currently open — which, when this
            // menu is itself nested (e.g. inside the overflow row's submenu),
            // closes the user's breadcrumb out from under them.
            subMenu._getTopMenu = () => targetMenu;

            for (const childVariant of children) {
                const child = childVariant.deep_unpack();
                this._addSubMenuItem(subMenu.menu, child);
            }

            targetMenu.addMenuItem(subMenu);
            this._lastMenuItemType = 'submenu';
            return;
        }

        const menuItem = new PopupMenu.PopupMenuItem(label);
        if (!enabled) {
            menuItem.setSensitive(false);
        }

        this._applyToggleOrnament(menuItem, properties);
        this._applyMenuItemIcon(properties, null, menuItem);

        menuItem.connect('activate', () => {
            this._activateMenuItem(itemId, label);
        });

        targetMenu.addMenuItem(menuItem);
        this._lastMenuItemType = 'item';

        if (children && children.length > 0) {
            for (const childVariant of children) {
                const child = childVariant.deep_unpack();
                this._addMenuItem(child, targetMenu);
            }
        }
    }

    _addSubMenuItem(submenu, item) {
        const [itemId, properties, children] = item;

        const rawLabel = properties['label']?.deep_unpack() || '';
        const label = stripMnemonics(rawLabel);
        const visible = properties['visible']?.deep_unpack() ?? true;
        const enabled = properties['enabled']?.deep_unpack() ?? true;
        const type = properties['type']?.deep_unpack() || '';

        if (!visible) return;

        if (type === 'separator' || label === '') {
            submenu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
            return;
        }

        const menuItem = new PopupMenu.PopupMenuItem(label);
        if (!enabled) {
            menuItem.setSensitive(false);
        }

        this._applyToggleOrnament(menuItem, properties);
        this._applyMenuItemIcon(properties, null, menuItem);

        menuItem.connect('activate', () => {
            this._activateMenuItem(itemId, label);
        });

        submenu.addMenuItem(menuItem);
    }

    // True if the DBusMenu properties carry a renderable icon-name or
    // icon-data field. Used to decide whether a PopupSubMenuMenuItem should
    // be created with its `wantIcon` slot.
    _menuItemHasIcon(properties) {
        if (properties['icon-name']?.deep_unpack())
            return true;
        const iconDataVariant = properties['icon-data'];
        if (!iconDataVariant)
            return false;
        try {
            const raw = iconDataVariant.deep_unpack();
            return raw && raw.length > 0;
        } catch (e) {
            return false;
        }
    }

    // Resolve `icon-name` / `icon-data` from DBusMenu item properties and
    // apply it. Two modes:
    //   - `targetIcon` passed: an existing St.Icon (e.g. a
    //     PopupSubMenuMenuItem's `icon` slot) is populated in place.
    //   - `menuItem` passed: a fresh St.Icon is built and inserted
    //     immediately before the item's label.
    // icon-data is a raw 'ay' byte array — DBusMenu spec says it's PNG.
    _applyMenuItemIcon(properties, targetIcon, menuItem) {
        const iconName = properties['icon-name']?.deep_unpack();
        let gicon = null;
        if (!iconName) {
            const iconDataVariant = properties['icon-data'];
            if (iconDataVariant) {
                try {
                    const raw = iconDataVariant.deep_unpack();
                    if (raw && raw.length > 0) {
                        const bytes = raw instanceof GLib.Bytes
                            ? raw : GLib.Bytes.new(raw);
                        gicon = Gio.BytesIcon.new(bytes);
                    }
                } catch (e) {
                    debug(`Failed to decode icon-data for menu item: ${e.message}`);
                }
            }
        }

        if (!iconName && !gicon)
            return;

        if (targetIcon) {
            if (iconName)
                targetIcon.icon_name = iconName;
            else
                targetIcon.gicon = gicon;
            return;
        }

        const icon = new St.Icon({
            style_class: 'popup-menu-icon',
            ...(iconName ? { icon_name: iconName } : { gicon }),
        });
        if (menuItem.label && menuItem.contains(menuItem.label))
            menuItem.insert_child_below(icon, menuItem.label);
        else
            menuItem.add_child(icon);
    }

    _applyToggleOrnament(menuItem, properties) {
        const toggleType = properties['toggle-type']?.deep_unpack() || '';
        const toggleState = properties['toggle-state']?.deep_unpack() ?? -1;
        if (toggleType === 'checkmark') {
            menuItem.setOrnament(toggleState === 1
                ? PopupMenu.Ornament.CHECK : PopupMenu.Ornament.NONE);
        } else if (toggleType === 'radio') {
            menuItem.setOrnament(toggleState === 1
                ? PopupMenu.Ornament.DOT : PopupMenu.Ornament.NONE);
        }
    }

    _activateMenuItem(itemId, label) {
        debug(`Activating menu item: ${label} (id=${itemId})`);

        const bus = Gio.DBus.session;

        bus.call(
            this._busName,
            this._menuPath,
            'com.canonical.dbusmenu',
            'Event',
            new GLib.Variant('(isvu)', [itemId, 'clicked', new GLib.Variant('i', 0), 0]),
            null,
            Gio.DBusCallFlags.NONE,
            -1,
            null,
            (conn, result) => {
                try {
                    conn.call_finish(result);
                    debug(`Menu item activated successfully`);
                } catch (e) {
                    debug(`Failed to activate menu item: ${e}`);
                }
            }
        );
    }

    vfunc_event(event) {
        if (!HAS_TOUCH_GESTURES)
            this._trackTouch(event);

        if (event.type() !== Clutter.EventType.BUTTON_PRESS)
            return Clutter.EVENT_PROPAGATE;

        const button = event.get_button();

        if (button === Clutter.BUTTON_SECONDARY) {
            this.menu.toggle();
            return Clutter.EVENT_STOP;
        }

        if (button === Clutter.BUTTON_MIDDLE) {
            this._secondaryActivate();
            return Clutter.EVENT_STOP;
        }

        if (button !== Clutter.BUTTON_PRIMARY)
            return Clutter.EVENT_PROPAGATE;

        this._primaryClick(event.get_time());
        return Clutter.EVENT_STOP;
    }

    // A left click, or a tap.
    _primaryClick(timestamp) {
        const mode = this._settings.get_string('click-action');

        if (mode === 'menu') {
            this.menu.toggle();
            return;
        }

        if (mode === 'activate') {
            this._primaryActivate(timestamp);
            return;
        }

        // 'activate-double': open on double click, menu on single click.
        // Clutter events carry no click count here, so the pending single-click
        // timer doubles as the "a press just happened" flag: a second press
        // before it fires is the double click (open the app); otherwise the
        // timer runs out and shows the menu.
        if (this._clickTimeoutId) {
            this._clearClickTimeout();
            this._primaryActivate(timestamp);
        } else {
            this._clickTimeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT,
                DOUBLE_CLICK_INTERVAL_MS, () => {
                    this._clickTimeoutId = 0;
                    this.menu.toggle();
                    return GLib.SOURCE_REMOVE;
                });
        }
    }

    _clearClickTimeout() {
        if (this._clickTimeoutId) {
            GLib.source_remove(this._clickTimeoutId);
            this._clickTimeoutId = 0;
        }
    }

    // Touch never reaches vfunc_event as a button press, so it gets gestures
    // of its own, which leave the mouse to vfunc_event. They act on release
    // or after a hold, never on touch-down: opening the menu takes a grab,
    // which would keep a swipe that starts on the icon (down from the panel,
    // say) from reaching the gesture it was meant for.
    _addTouchGestures() {
        const touchOnly = (_gesture, event) =>
            event.type() === Clutter.EventType.TOUCH_BEGIN;

        const tapGesture = new Clutter.ClickGesture();
        tapGesture.connectObject(
            'should-handle-sequence', touchOnly,
            'recognize', () => this._primaryClick(Clutter.get_current_event_time()),
            this);
        this.add_action(tapGesture);

        const longPressGesture = new Clutter.LongPressGesture();
        longPressGesture.connectObject(
            'should-handle-sequence', touchOnly,
            'recognize', () => this._longPress(),
            this);
        this.add_action(longPressGesture);
    }

    // _addTouchGestures by hand, for GNOME 48 and earlier: a touch that ends
    // within the drag threshold of where it began is a tap, and one held there
    // for LONG_PRESS_MS is a long press.
    _trackTouch(event) {
        const type = event.type();

        if (type === Clutter.EventType.TOUCH_BEGIN) {
            this._cancelTouch();
            this._touchOrigin = event.get_coords();
            this._longPressTimeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT,
                LONG_PRESS_MS, () => {
                    this._longPressTimeoutId = 0;
                    this._touchOrigin = null;
                    this._longPress();
                    return GLib.SOURCE_REMOVE;
                });
            return;
        }

        const touchTypes = [
            Clutter.EventType.TOUCH_UPDATE,
            Clutter.EventType.TOUCH_END,
            Clutter.EventType.TOUCH_CANCEL,
        ];
        if (!this._touchOrigin || !touchTypes.includes(type))
            return;

        const [x, y] = event.get_coords();
        const [originX, originY] = this._touchOrigin;
        const threshold = St.Settings.get().drag_threshold;
        const moved = Math.abs(x - originX) > threshold ||
            Math.abs(y - originY) > threshold;

        if (type === Clutter.EventType.TOUCH_UPDATE && !moved)
            return;

        this._cancelTouch();
        if (type === Clutter.EventType.TOUCH_END && !moved)
            this._primaryClick(event.get_time());
    }

    _cancelTouch() {
        this._touchOrigin = null;
        if (this._longPressTimeoutId) {
            GLib.source_remove(this._longPressTimeoutId);
            this._longPressTimeoutId = 0;
        }
    }

    // Touch has no right click, so a long press opens the menu instead.
    _longPress() {
        if (!this.menu.isOpen)
            this.menu.toggle();
    }

    toggleMenuWithKeyFocus() {
        // If the layout has changed, the DBusMenu round-trip in _loadMenu
        // replaces every item, destroying whatever is focused here, and
        // _fetchMenuLayout focuses again. Focusing now still matters: Escape
        // and Left/Right work during the round-trip, and a menu whose layout
        // has not changed keeps this focus.
        this._focusOnOpen = !this.menu.isOpen;
        this.menu.toggle();
        if (this.menu.isOpen)
            this.menu.actor.navigate_focus(null, St.DirectionType.TAB_FORWARD, false);
    }

    _iconCoords() {
        const [x, y] = this.get_transformed_position();
        return [Math.round(x), Math.round(y)];
    }

    _primaryActivate(timestamp) {
        const isMenu = this._proxy?.get_cached_property('ItemIsMenu')?.deep_unpack() ?? false;
        if (isMenu) {
            this.menu.toggle();
            return;
        }
        const activate = () => this._callSNIMethod('Activate', () => this.menu.toggle());

        // Mutter 49+ accepts a null app info, avoiding a startup cursor for
        // an already running app. Older shells still use plain Activate.
        if (!this._proxy || !this._supportsActivationToken ||
            Number.parseInt(Config.PACKAGE_VERSION, 10) < 49 ||
            GLib.getenv('XDG_SESSION_TYPE') !== 'wayland') {
            activate();
            return;
        }

        // Give the app the click's focus token before it raises its window.
        // Otherwise Wayland clients can just get a "window is ready" banner.
        // Adapted from provideActivationToken() in the AppIndicator extension
        // (https://github.com/ubuntu/gnome-shell-extension-appindicator).
        const context = global.create_app_launch_context(timestamp, -1);
        const token = context.get_startup_notify_id(null, []);
        if (!token) {
            activate();
            return;
        }

        const cancellable = this._cancellable;
        this._proxy.call('ProvideXdgActivationToken', new GLib.Variant('(s)', [token]),
            Gio.DBusCallFlags.NONE, ACTIVATION_TOKEN_TIMEOUT_MS, cancellable, (proxy, result) => {
                try {
                    proxy.call_finish(result);
                } catch (e) {
                    context.launch_failed(token);
                    if (e.matches(Gio.DBusError, Gio.DBusError.UNKNOWN_METHOD))
                        this._supportsActivationToken = false;
                }
                if (!cancellable.is_cancelled())
                    activate();
            });
    }

    _secondaryActivate() {
        this._callSNIMethod('SecondaryActivate', null);
    }

    _callSNIMethod(method, onError) {
        const [x, y] = this._iconCoords();
        Gio.DBus.session.call(
            this._busName,
            this._objectPath,
            'org.kde.StatusNotifierItem',
            method,
            new GLib.Variant('(ii)', [x, y]),
            null,
            Gio.DBusCallFlags.NONE,
            -1,
            this._cancellable,
            (conn, result) => {
                try {
                    conn.call_finish(result);
                } catch (e) {
                    // Cancellation means the item was destroyed while the call
                    // was in flight; the menu/actor are gone, so don't fall back.
                    if (e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                        return;
                    debug(`${method} failed for ${this._busName}: ${e}`);
                    if (onError)
                        onError();
                }
            }
        );
    }

    destroy() {
        if (this._cancellable) {
            this._cancellable.cancel();
            this._cancellable = null;
        }

        this._clearClickTimeout();
        this._clearIconFetchTimeout();
        this._cancelTouch();

        if (this._menuOpenStateId && this.menu) {
            this.menu.disconnect(this._menuOpenStateId);
            this._menuOpenStateId = 0;
        }

        if (this._proxyPropertiesChangedId && this._proxy) {
            this._proxy.disconnect(this._proxyPropertiesChangedId);
            this._proxyPropertiesChangedId = 0;
        }

        const bus = Gio.DBus.session;
        for (const signalId of this._signalIds)
            bus.signal_unsubscribe(signalId);
        this._signalIds = [];

        this._proxy = null;

        if (this._tempFilePath) {
            try {
                const file = Gio.File.new_for_path(this._tempFilePath);
                file.delete(null);
            } catch (e) {
                // Ignore cleanup errors - file may not exist or already deleted
            }
            this._tempFilePath = null;
        }

        debug(`Destroyed TrayItem for ${this._busName}`);
        super.destroy();
    }
});

const OverflowButton = GObject.registerClass(
class OverflowButton extends PanelMenu.Button {
    _init(extensionPath, settings) {
        super._init(0.5, 'StatusTray-Overflow');

        this._extensionPath = extensionPath;
        this._settings = settings;
        this._overflowedItems = [];
        this._iconActor = null;
        this._iconUpdateSourceId = 0;

        this.add_style_class_name('status-tray-button');
        this.add_style_class_name('status-tray-overflow-button');
        _applyIconPadding(this, this._settings);

        this.updateOverflowIcon();

        // Rows keyed by the source TrayItem so we can update in place on
        // display-changed signals without rebuilding the whole submenu.
        this._rows = new Map();

        this._panelForeground = null;
    }

    updateOverflowIcon() {
        if (this._iconUpdateSourceId) {
            GLib.source_remove(this._iconUpdateSourceId);
            this._iconUpdateSourceId = 0;
        }

        const style = this._getOverflowIconStyle();
        if (style === 'custom') {
            this._setIconActor(this._buildCustomIcon());
            return;
        }
        if (style !== 'static' && this._overflowedItems.length > 0) {
            this._setIconActor(this._buildDynamicIcon(style));
            return;
        }

        this._setIconActor(this._buildStaticIcon());
    }

    // Idle-coalesce repeated rebuilds. A single setting change (e.g.
    // icon-mode) can fire 'display-changed' on every overflowed TrayItem in
    // quick succession; without coalescing each one would destroy and
    // recreate the preview widget. The idle callback runs once after the
    // current event burst settles.
    _scheduleIconUpdate() {
        if (this._iconUpdateSourceId)
            return;

        this._iconUpdateSourceId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this._iconUpdateSourceId = 0;
            this.updateOverflowIcon();
            return GLib.SOURCE_REMOVE;
        });
    }

    _getOverflowIconStyle() {
        const style = this._settings.get_string('overflow-icon-style');
        if (style === 'static' || style === 'dynamic-original' ||
            style === 'dynamic-symbolic' || style === 'custom')
            return style;
        // Legacy 'dynamic' followed the global icon-mode; preserve that mapping
        // so users who explicitly chose it keep the same appearance.
        if (style === 'dynamic') {
            const iconMode = this._settings.get_string('icon-mode');
            return iconMode === 'symbolic' ? 'dynamic-symbolic' : 'dynamic-original';
        }
        return 'static';
    }

    _buildStaticIcon() {
        const mode = this._settings.get_string('icon-mode');
        const fileName = mode === 'symbolic'
            ? 'status-tray-symbolic.svg'
            : 'status-tray.svg';
        const file = Gio.File.new_for_path(
            GLib.build_filenamev([this._extensionPath, 'icons', fileName])
        );
        return new St.Icon({
            style_class: 'system-status-icon status-tray-icon',
            style: `icon-size: ${this._settings.get_int('icon-size')}px;`,
            gicon: new Gio.FileIcon({ file }),
        });
    }

    _buildCustomIcon() {
        const value = this._settings.get_string('overflow-custom-icon');
        if (!value)
            return this._buildStaticIcon();

        const sizeStyle = `icon-size: ${this._settings.get_int('icon-size')}px;`;
        if (value.startsWith('/')) {
            const file = Gio.File.new_for_path(value);
            if (!file.query_exists(null)) {
                debug(`Custom overflow icon path missing: ${value}`);
                return this._buildStaticIcon();
            }
            return new St.Icon({
                style_class: 'system-status-icon status-tray-icon',
                style: sizeStyle,
                gicon: new Gio.FileIcon({ file }),
            });
        }
        return new St.Icon({
            style_class: 'system-status-icon status-tray-icon',
            style: sizeStyle,
            icon_name: value,
        });
    }

    // Contrasting colour for the monochrome-preview halo. On a dark panel the
    // glyphs are light, so the halo is dark (≈ panel background) and vice
    // versa.
    _haloColor() {
        return isPanelDark(this, this._settings)
            ? 'rgba(46, 52, 54, 0.95)'
            : 'rgba(245, 245, 245, 0.95)';
    }

    // Overflowed TrayItems are hidden, and St doesn't restyle hidden widgets
    // until they're shown again, so they can't notice the panel's colours
    // changing themselves. Refresh the preview and the menu rows from here.
    vfunc_style_changed() {
        super.vfunc_style_changed();
        if (!panelForegroundChanged(this, this._settings))
            return;
        for (const [trayItem, subItem] of this._rows)
            this._applyRowIcon(subItem, trayItem);
        this._scheduleIconUpdate();
    }

    _buildDynamicIcon(style) {
        // Preview mosaic tracks the tray icon size: base geometry is tuned for
        // 16px, so scale every dimension by the configured size over 16.
        const scale = this._settings.get_int('icon-size') / 16;
        const canvas = Math.round(OVERFLOW_PREVIEW_SIZE * scale);
        const preview = new St.Widget({
            style_class: 'system-status-icon status-tray-overflow-preview',
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
            width: canvas,
            height: canvas,
            layout_manager: new Clutter.FixedLayout(),
        });
        preview.set_size(canvas, canvas);

        const items = this._overflowedItems.slice(0, OVERFLOW_PREVIEW_LIMIT);
        const positions = this._getPreviewPositions(items.length);
        const forceMode = style === 'dynamic-symbolic' ? 'symbolic' : 'original';
        // Derive from forceMode so the halo and the colour treatment can't
        // diverge if another style value is added later.
        const withHalo = forceMode === 'symbolic';

        for (let i = 0; i < items.length; i++) {
            const base = positions[i];
            const x = Math.round(base.x * scale);
            const y = Math.round(base.y * scale);
            const size = Math.round(base.size * scale);

            // Halo first (drawn behind), then glyph — done per icon so each
            // icon's halo carves a gap into the icon beneath it. Only icons
            // recolourable via `color` (symbolic/named) get a halo; pixmap
            // icons aren't flatly recolourable and are already desaturated in
            // monochrome mode, so the merge is milder for them.
            const src = items[i]._icon;
            const srcGicon = src?.get_gicon();
            const recolourable = !!src &&
                (!!src.icon_name || (!!srcGicon && !(srcGicon instanceof St.ImageContent)));
            if (withHalo && recolourable) {
                const haloSize = size + Math.round(OVERFLOW_PREVIEW_HALO_MARGIN * scale);
                const inset = Math.round(OVERFLOW_PREVIEW_HALO_INSET * scale);
                const halo = new St.Icon({
                    style_class: 'status-tray-overflow-preview-icon',
                });
                halo.set_position(x - inset, y - inset);
                halo.set_size(haloSize, haloSize);
                this._applyTrayItemIcon(halo, items[i], haloSize, 'symbolic');
                // Flatten to a solid silhouette in the halo colour: drop the
                // effects/recolour _applyTrayItemIcon added and force `color`.
                halo.clear_effects();
                halo.set_style(`icon-size: ${haloSize}px; -st-icon-style: symbolic; color: ${this._haloColor()};`);
                preview.add_child(halo);
            }

            const icon = new St.Icon({
                style_class: 'status-tray-overflow-preview-icon',
            });
            icon.set_position(x, y);
            icon.set_size(size, size);
            this._applyTrayItemIcon(icon, items[i], size, forceMode);
            preview.add_child(icon);
        }

        return preview;
    }

    _getPreviewPositions(count) {
        if (count === 1)
            return [{ x: 1, y: 1, size: OVERFLOW_PREVIEW_SOLO_ICON_SIZE }];
        if (count === 2)
            return [
                { x: 0, y: 2, size: OVERFLOW_PREVIEW_STACK_ICON_SIZE },
                { x: 5, y: 2, size: OVERFLOW_PREVIEW_STACK_ICON_SIZE },
            ];
        if (count === 3)
            return [
                { x: 0, y: 0, size: OVERFLOW_PREVIEW_GRID_ICON_SIZE },
                { x: 7, y: 0, size: OVERFLOW_PREVIEW_GRID_ICON_SIZE },
                { x: 4, y: 7, size: OVERFLOW_PREVIEW_GRID_ICON_SIZE },
            ];
        return [
            { x: 0, y: 0, size: OVERFLOW_PREVIEW_GRID_ICON_SIZE },
            { x: 7, y: 0, size: OVERFLOW_PREVIEW_GRID_ICON_SIZE },
            { x: 0, y: 7, size: OVERFLOW_PREVIEW_GRID_ICON_SIZE },
            { x: 7, y: 7, size: OVERFLOW_PREVIEW_GRID_ICON_SIZE },
        ];
    }

    _setIconActor(actor) {
        if (this._iconActor)
            this._iconActor.destroy();

        this._iconActor = actor;
        this.add_child(actor);
    }

    setOverflowedItems(trayItems) {
        this._overflowedItems = trayItems;

        // Disconnect every TrayItem we wired up last time, not just the ones
        // dropping out of the set: the loop below reconnects 'display-changed'
        // for the whole new set, and connectObject appends rather than
        // replaces, so sparing the survivors stacks a duplicate handler on
        // each of them on every call. connectObject/disconnectObject uses
        // `this` as the owner.
        for (const trayItem of this._rows.keys())
            trayItem.disconnectObject(this);

        this.menu.removeAll();
        this._rows.clear();

        for (const trayItem of trayItems) {
            const label = trayItem._computeDisplayName() || trayItem._appId || 'Unknown';
            const subItem = new PopupMenu.PopupSubMenuMenuItem(label, true);
            this._applyRowIcon(subItem, trayItem);

            // PopupSubMenu.open() is a no-op when isEmpty() is true, which
            // would prevent 'open-state-changed' from firing and leave us
            // unable to lazily populate the menu. Seed with a placeholder
            // so the submenu is always openable.
            this._seedPlaceholder(subItem.menu);

            subItem._populated = false;
            subItem.menu.connect('open-state-changed', (_menu, isOpen) => {
                if (isOpen && !subItem._populated) {
                    subItem._populated = true;
                    trayItem._loadMenu(subItem.menu);
                }
            });

            this.menu.addMenuItem(subItem);
            this._rows.set(trayItem, subItem);

            trayItem.connectObject('display-changed', () => {
                this._refreshRow(trayItem);
            }, this);
        }

        this.updateOverflowIcon();
    }

    toggleMenuWithKeyFocus() {
        // No re-focus flag as on TrayItem: setOverflowedItems populates these
        // rows synchronously, so they already exist when the menu opens.
        this.menu.toggle();
        if (this.menu.isOpen)
            this.menu.actor.navigate_focus(null, St.DirectionType.TAB_FORWARD, false);
    }

    _seedPlaceholder(menu) {
        menu.removeAll();
        // The items _loadMenu built are gone, so its next load must build
        // them again even if the layout has not changed.
        menu._statusTrayLayout = null;
        menu.addMenuItem(new PopupMenu.PopupMenuItem('Loading...', {
            reactive: false,
            style_class: 'popup-inactive-menu-item',
        }));
    }

    _applyRowIcon(subItem, trayItem) {
        this._applyTrayItemIcon(subItem.icon, trayItem);
    }

    _applyTrayItemIcon(targetIcon, trayItem, iconSize = 16, forceMode = null) {
        const src = trayItem._icon;
        if (!src)
            return;

        // Reset every potential source so switching between branches (e.g.
        // gicon → named icon on refresh) doesn't leave stale state behind.
        targetIcon.gicon = null;
        targetIcon.icon_name = null;

        // Pixmap-backed icons (Electron/Flatpak apps, IconPixmap fallback)
        // arrive here as an St.ImageContent gicon, which is shareable across
        // actors, so they take the gicon branch like any other.
        let sourceApplied = false;
        const gicon = src.get_gicon();
        if (gicon) {
            targetIcon.set_gicon(gicon);
            sourceApplied = true;
        } else if (src.icon_name) {
            targetIcon.set_icon_name(src.icon_name);
            sourceApplied = true;
        }

        if (!sourceApplied) {
            targetIcon.set_icon_name(FALLBACK_ICON_NAME);
            targetIcon.set_style(`icon-size: ${iconSize}px;`);
            return;
        }

        // Mirror the panel icon's symbolic/recolour/effect treatment onto the
        // row so the overflow popup matches the per-app tuning. Delegates to
        // the same routine the panel uses; the trayItem reads its own _icon's
        // properties to decide style/effects.
        trayItem._applySymbolicStyle(targetIcon, iconSize, forceMode);
    }

    _refreshRow(trayItem) {
        const subItem = this._rows.get(trayItem);
        if (!subItem)
            return;
        const label = trayItem._computeDisplayName() || trayItem._appId || 'Unknown';
        subItem.label.text = label;
        this._applyRowIcon(subItem, trayItem);
        this._scheduleIconUpdate();
        // Force the submenu to refetch on next open so menu contents stay
        // in sync if the app's menu tree changed. Re-seed the placeholder
        // so the submenu is still openable (see note in setOverflowedItems).
        subItem._populated = false;
        this._seedPlaceholder(subItem.menu);
    }

    destroy() {
        if (this._iconUpdateSourceId) {
            GLib.source_remove(this._iconUpdateSourceId);
            this._iconUpdateSourceId = 0;
        }
        for (const trayItem of this._rows.keys())
            trayItem.disconnectObject(this);
        this._rows.clear();
        this._overflowedItems = [];
        this._iconActor = null;
        super.destroy();
    }
});

/**
 * The scrolling part of the icon strip. It shows overflow-strip-width icons;
 * the rest scroll, and wherever more icons lie past an edge, part of the next
 * one peeks out there, fading.
 */
const IconStripView = GObject.registerClass(
class IconStripView extends St.ScrollView {
    _init(settings) {
        super._init({
            style_class: 'status-tray-strip',
            hscrollbar_policy: St.PolicyType.EXTERNAL,
            vscrollbar_policy: St.PolicyType.NEVER,
            x_expand: false,
            y_expand: true,
            child: new St.BoxLayout({ y_expand: true }),
        });

        this._settings = settings;
        this._fadeOffset = 0;
    }

    setFadeOffset(offset) {
        if (offset === this._fadeOffset)
            return;
        this._fadeOffset = offset;
        this.set_style(`-st-hfade-offset: ${offset}px;`);
    }

    vfunc_get_preferred_width(forHeight) {
        const [, natural] = super.vfunc_get_preferred_width(forHeight);

        // Slots are as wide as the widest icon, so the cap follows the icon
        // size and padding settings.
        let slot = 0;
        for (const child of this.child.get_children()) {
            if (child.visible)
                slot = Math.max(slot, child.get_preferred_width(-1)[1]);
        }
        // With more icons than fit, part of the next one peeks out at the
        // edge, cut off and faded, to show the strip scrolls. Rounded, as a
        // fractional width would leave the actors beside it on half pixels.
        const count = Math.max(1, this._settings.get_int('overflow-strip-width'));
        const width = Math.min(natural,
            Math.round(slot * (count + STRIP_PEEK_FRACTION)));

        // A crowded panel can squeeze the strip down to one icon. The rest
        // still scroll.
        return [Math.min(width, slot), width];
    }

    vfunc_scroll_event(event) {
        // Wheels mostly scroll vertically, and the strip only moves sideways,
        // so either axis moves it. Emulated steps repeat a smooth scroll that
        // has already been handled.
        if (event.get_flags() & Clutter.EventFlags.POINTER_EMULATED)
            return Clutter.EVENT_STOP;

        const adjustment = this.hadjustment;
        adjustment.remove_transition('value');
        switch (event.get_scroll_direction()) {
        case Clutter.ScrollDirection.SMOOTH: {
            const [dx, dy] = event.get_scroll_delta();
            adjustment.adjust_for_scroll_event(dx + dy);
            break;
        }
        case Clutter.ScrollDirection.UP:
        case Clutter.ScrollDirection.LEFT:
            adjustment.adjust_for_scroll_event(-1);
            break;
        case Clutter.ScrollDirection.DOWN:
        case Clutter.ScrollDirection.RIGHT:
            adjustment.adjust_for_scroll_event(1);
            break;
        }
        return Clutter.EVENT_STOP;
    }

    // A press on an icon partly hidden at an edge scrolls it into view instead
    // of reaching the icon.
    vfunc_captured_event(event) {
        if (event.type() !== Clutter.EventType.BUTTON_PRESS)
            return Clutter.EVENT_PROPAGATE;

        const [x] = event.get_coords();
        for (const child of this.child.get_children()) {
            const [left] = child.get_transformed_position();
            const [width] = child.get_transformed_size();
            if (x >= left && x < left + width) {
                return this.scrollToChild(child, true)
                    ? Clutter.EVENT_STOP
                    : Clutter.EVENT_PROPAGATE;
            }
        }
        return Clutter.EVENT_PROPAGATE;
    }

    // Scrolls `child` clear of the edge fades, easing there if `animate`.
    // Returns whether it had to move.
    scrollToChild(child, animate) {
        const adjustment = this.hadjustment;
        const { value, lower, upper } = adjustment;
        const pageSize = adjustment.page_size;
        const { x1, x2 } = child.get_allocation_box();
        // Fades wider than the room beside the icon would push it back and
        // forth on every click, so on a narrow strip they give way.
        const margin = Math.min(this._fadeOffset,
            Math.max(0, (pageSize - (x2 - x1)) / 2));

        let target = value;
        if (x1 < value + margin)
            target = x1 - margin;
        else if (x2 > value + pageSize - margin)
            target = x2 - pageSize + margin;
        target = Math.max(lower, Math.min(target, upper - pageSize));
        if (Math.abs(target - value) < 1)
            return false;

        adjustment.remove_transition('value');
        if (animate) {
            adjustment.ease(target, {
                duration: STRIP_ANIMATION_TIME,
                mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            });
        } else {
            adjustment.value = target;
        }
        return true;
    }

    // Opens or shuts the strip, sliding it by easing its width.
    slide(open, animate) {
        if (!animate) {
            this.remove_transition('width');
            this.set_width(-1);
            this.visible = open;
            return;
        }

        if (open) {
            // Asked directly: a fixed width left by an unfinished slide would
            // otherwise answer for the natural one.
            const [, natural] = this.vfunc_get_preferred_width(-1);
            if (!this.visible) {
                this.set_width(0);
                this.show();
            }
            this.ease({
                width: natural,
                duration: STRIP_ANIMATION_TIME,
                mode: Clutter.AnimationMode.EASE_OUT_QUAD,
                onComplete: () => this.set_width(-1),
            });
        } else if (this.visible) {
            this.ease({
                width: 0,
                duration: STRIP_ANIMATION_TIME,
                mode: Clutter.AnimationMode.EASE_OUT_QUAD,
                onComplete: () => {
                    this.hide();
                    this.set_width(-1);
                },
            });
        }
    }
});

/**
 * The 'strip' overflow mode: a chevron button that slides a scrolling strip of
 * tray icons out of the panel beside it, and back again.
 *
 * The strip holds the overflowed TrayItems themselves, moved out of the panel
 * box, so each keeps its own clicks and menu. Only this class moves them,
 * which keeps the 'menu' mode clear of it. destroy() puts the icons back in
 * the panel first: destroying the strip with an icon still inside would
 * destroy that TrayItem too.
 */
const IconStripButton = GObject.registerClass(
class IconStripButton extends PanelMenu.Button {
    _init(settings, boxName, expanded) {
        super._init(0.5, 'StatusTray-Strip', true);

        this._settings = settings;
        // The strip opens to the right of the chevron. In the right box the
        // panel pushes the chevron left to make room, so it points that way.
        this._opensLeft = boxName === 'right';
        this._expanded = expanded;
        // The TrayItems in the strip, in order.
        this._items = [];

        this.add_style_class_name('status-tray-button');
        _applyIconPadding(this, this._settings);

        this._icon = new St.Icon({ style_class: 'system-status-icon status-tray-icon' });
        this.add_child(this._icon);
        this._syncIcon();

        // The extension puts this in the panel box, after the button.
        this._view = new IconStripView(settings);
        this._view.visible = expanded;

        // Keyboard focus can move to an icon scrolled out of view, and a menu
        // opened from it is placed at the next layout, so scroll it in now.
        global.stage.connectObject('notify::key-focus', () => {
            const focus = global.stage.get_key_focus();
            if (!focus)
                return;
            const trayItem = this._items.find(t => t.container.contains(focus));
            if (trayItem)
                this._view.scrollToChild(trayItem.container, false);
        }, this);

        this._syncSize();
    }

    get view() {
        return this._view;
    }

    get expanded() {
        return this._expanded;
    }

    holds(trayItem) {
        return this._items.includes(trayItem);
    }

    vfunc_event(event) {
        const type = event.type();
        const activated =
            type === Clutter.EventType.BUTTON_PRESS ||
            type === Clutter.EventType.TOUCH_BEGIN ||
            (type === Clutter.EventType.KEY_PRESS &&
             [Clutter.KEY_Return, Clutter.KEY_KP_Enter, Clutter.KEY_space]
                 .includes(event.get_key_symbol()));
        if (!activated)
            return Clutter.EVENT_PROPAGATE;

        this.setExpanded(!this._expanded, true);
        return Clutter.EVENT_STOP;
    }

    setExpanded(expanded, animate) {
        this._expanded = expanded;
        this._syncIcon();
        if (!expanded) {
            for (const trayItem of this._items)
                trayItem.menu.close();
        }
        this._view.slide(expanded, animate);
    }

    // For the status-tray-toggle-menu shortcut: opens the strip if need be,
    // and the first icon's menu with it.
    toggleMenuWithKeyFocus() {
        const trayItem = this._items.find(t => t.container.visible);
        if (!trayItem)
            return;
        if (!this._expanded)
            this.setExpanded(true, false);
        trayItem.toggleMenuWithKeyFocus();
    }

    // Takes `trayItems` into the strip, in order, and hands any others it
    // holds back to the panel, just before the chevron. The caller lays the
    // panel box out again afterwards.
    setItems(trayItems) {
        const previous = new Set(this._items);
        for (const trayItem of this._items) {
            if (!trayItems.includes(trayItem))
                this._release(trayItem);
        }

        // An item not in the panel yet joins on a later call, once it is.
        this._items = trayItems.filter(t => t.container.get_parent());

        const strip = this._view.child;
        for (const [index, trayItem] of this._items.entries()) {
            const container = trayItem.container;
            if (container.get_parent() !== strip) {
                container.get_parent().remove_child(container);
                strip.add_child(container);
            }
            if (!previous.has(trayItem))
                this._watch(trayItem);
            // Placed in ascending order, so moving one never shifts those
            // already placed.
            strip.set_child_at_index(container, index);
        }

        this._syncSize();
    }

    refreshPadding() {
        _applyIconPadding(this, this._settings);
        this._syncSize();
    }

    _watch(trayItem) {
        // The container goes first when a TrayItem is destroyed, before the
        // extension's own 'destroy' handler can call setItems, which must not
        // then try to hand the dead container back.
        trayItem.container.connectObject('destroy', () => {
            this._items = this._items.filter(t => t !== trayItem);
        }, this);
        // Menus switched to by hovering open against an icon that may be
        // half scrolled out. The menu is placed at the next layout, so
        // scrolling it in now is in time.
        trayItem.menu.connectObject('open-state-changed', (_menu, isOpen) => {
            if (isOpen)
                this._view.scrollToChild(trayItem.container, false);
        }, this);
    }

    _release(trayItem) {
        const container = trayItem.container;
        container.disconnectObject(this);
        trayItem.menu.disconnectObject(this);

        this._view.child.remove_child(container);
        this.container.get_parent().insert_child_below(container, this.container);
    }

    _syncIcon() {
        const pointsLeft = this._opensLeft !== this._expanded;
        this._icon.icon_name = pointsLeft ? 'pan-start-symbolic' : 'pan-end-symbolic';
    }

    // Follows the icon size, padding and strip width settings.
    _syncSize() {
        const iconSize = this._settings.get_int('icon-size');
        this._icon.set_style(`icon-size: ${iconSize}px;`);
        // The fade covers the part of an icon that peeks out.
        const slot = iconSize + this._settings.get_int('icon-padding');
        this._view.setFadeOffset(Math.round(slot * STRIP_PEEK_FRACTION));
        this._view.queue_relayout();
    }

    destroy() {
        global.stage.disconnectObject(this);
        for (const trayItem of this._items)
            this._release(trayItem);
        this._items = [];
        this._view.destroy();
        super.destroy();
    }
});

class StatusNotifierWatcher {
    constructor(extension) {
        this._extension = extension;
        this._items = new Map();
        this._nameOwnerChangedIds = new Map();
        this._cancellable = new Gio.Cancellable();
        this._healthCheckTimeoutId = 0;
        this._pendingDelayIds = new Set();
        this._rescanTimeoutIds = new Set();

        const nodeInfo = Gio.DBusNodeInfo.new_for_xml(SNW_INTERFACE_XML);
        const ifaceInfo = nodeInfo.lookup_interface('org.kde.StatusNotifierWatcher');

        this._dbusImpl = Gio.DBusExportedObject.wrapJSObject(ifaceInfo, this);

        try {
            this._dbusImpl.export(Gio.DBus.session, WATCHER_OBJECT_PATH);
            debug('StatusNotifierWatcher exported on D-Bus');
        } catch (e) {
            debug(`Failed to export StatusNotifierWatcher: ${e.message}`);
        }

        this._ownNameId = Gio.DBus.session.own_name(
            WATCHER_BUS_NAME,
            Gio.BusNameOwnerFlags.NONE,
            () => {
                debug(`Acquired bus name: ${WATCHER_BUS_NAME}`);
                try {
                    this._dbusImpl.emit_signal('StatusNotifierHostRegistered', null);
                } catch (e) {
                    debug(`Failed to emit StatusNotifierHostRegistered: ${e.message}`);
                }
            },
            () => {
                debug(`Lost bus name: ${WATCHER_BUS_NAME}`);
            }
        );

        this._seekExistingItems();
        this._scheduleRescans();

        // Schedule a delayed health check for items discovered above.
        // After suspend/resume, GNOME Shell disables and re-enables extensions,
        // so this constructor runs fresh each time. Stale Flatpak xdg-dbus-proxy
        // zombies often respond to initial property queries but break within
        // seconds — the delay gives them time to fail before we test.
        // At normal login this is harmless: all items pass the check.
        this._healthCheckTimeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 8000, () => {
            this._healthCheckTimeoutId = 0;
            this._healthCheckAllItems();
            return GLib.SOURCE_REMOVE;
        });
    }

    _busCall(name, objectPath, iface, method, params, replyType, timeoutMs) {
        return new Promise((resolve, reject) => {
            Gio.DBus.session.call(
                name,
                objectPath,
                iface,
                method,
                params,
                replyType ? new GLib.VariantType(replyType) : null,
                Gio.DBusCallFlags.NONE,
                timeoutMs,
                this._cancellable,
                (conn, res) => {
                    try {
                        resolve(conn.call_finish(res));
                    } catch (e) {
                        reject(e);
                    }
                }
            );
        });
    }

    // One sweep can't win the race on its own: at login gnome-session starts
    // autostart apps before extensions are enabled, so an app may export its
    // item any time in the first minute. Keep looking on a backoff.
    _scheduleRescans() {
        for (const delay of SNI_RESCAN_DELAYS_MS) {
            const id = GLib.timeout_add(GLib.PRIORITY_LOW, delay, () => {
                this._rescanTimeoutIds.delete(id);
                this._seekExistingItems();
                return GLib.SOURCE_REMOVE;
            });
            this._rescanTimeoutIds.add(id);
        }
    }

    // Find apps that registered before we claimed the watcher name
    async _seekExistingItems() {
        if (this._cancellable.is_cancelled())
            return;

        try {
            const result = await this._busCall(
                'org.freedesktop.DBus',
                '/org/freedesktop/DBus',
                'org.freedesktop.DBus',
                'ListNames',
                null,
                '(as)',
                SNI_PROBE_TIMEOUT_MS
            );

            const [names] = result.deep_unpack();
            const ownName = Gio.DBus.session.get_unique_name();
            const knownBusNames = new Set(
                [...this._items.values()].map(item => item.busName));

            // Probe every connection at once: done serially, a single
            // unresponsive service holds up the whole sweep for its timeout,
            // which at login is exactly when we can least afford it.
            const results = await Promise.allSettled(
                names
                    .filter(name => name.startsWith(':') &&
                        name !== ownName && !knownBusNames.has(name))
                    .map(name => this._discoverItemsOn(name)));

            const failed = results.filter(r => r.status === 'rejected').length;
            if (failed > 0)
                debug(`Sweep finished with ${failed} connection(s) erroring out`);
        } catch (e) {
            if (!isCancelled(e))
                debug(`Error seeking existing items: ${e.message}`);
        }
    }

    // Most apps export at the default path, so try that first; fall back to
    // walking the object tree for the ones that don't (Ayatana's
    // /org/ayatana/NotificationItem/<id>, Chromium's own path), which a probe
    // of a single hardcoded path can never see.
    async _discoverItemsOn(busName) {
        if (this._cancellable.is_cancelled())
            return;

        if (await this._checkForSNI(busName, DEFAULT_ITEM_OBJECT_PATH))
            return;

        const paths = await this._introspectForSNI(busName, '/');

        for (const objectPath of paths)
            this._registerIfNew(busName, objectPath);
    }

    async _introspectForSNI(busName, objectPath) {
        let nodeInfo;
        try {
            const result = await this._busCall(
                busName,
                objectPath,
                'org.freedesktop.DBus.Introspectable',
                'Introspect',
                null,
                '(s)',
                SNI_PROBE_TIMEOUT_MS
            );
            const [xml] = result.deep_unpack();
            nodeInfo = Gio.DBusNodeInfo.new_for_xml(xml);
        } catch (e) {
            // Not introspectable, nothing at this path, or malformed XML.
            return [];
        }

        const paths = nodeInfo.interfaces.some(
            i => i.name === 'org.kde.StatusNotifierItem') ? [objectPath] : [];

        const prefix = objectPath === '/' ? '' : objectPath;
        const children = await Promise.all(nodeInfo.nodes.map(node => {
            if (!node.path)
                return [];
            // Child names are relative, but some services emit absolute ones.
            const childPath = node.path.startsWith('/')
                ? node.path : `${prefix}/${node.path}`;
            return this._introspectForSNI(busName, childPath);
        }));

        return paths.concat(...children);
    }

    // A tree walk can still be settling when disable() cancels it, and the
    // paths it found beforehand come back afterwards.
    _registerIfNew(busName, objectPath) {
        const uniqueId = `${busName}${objectPath}`;
        if (this._cancellable.is_cancelled() || this._items.has(uniqueId))
            return;

        debug(`Found existing SNI: ${uniqueId}`);
        this._registerItemInternal(busName, objectPath);
    }

    _delay(ms) {
        return new Promise(resolve => {
            const id = GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
                this._pendingDelayIds.delete(id);
                resolve();
                return GLib.SOURCE_REMOVE;
            });
            this._pendingDelayIds.add(id);
        });
    }

    // After suspend/resume, Flatpak xdg-dbus-proxy zombies keep their bus name
    // alive but stop responding. We detect these and kill them so
    // NameOwnerChanged fires and cleans up normally.
    async _healthCheckAllItems() {
        // Delay to let D-Bus settle after resume
        await this._delay(5000);

        const bus = Gio.DBus.session;
        const staleItems = [];

        for (const [uniqueId, itemInfo] of this._items) {
            const isStale = await this._isItemStale(bus, itemInfo);
            if (isStale) {
                debug(`Health check failed for ${uniqueId}`);
                staleItems.push({uniqueId, busName: itemInfo.busName});
            } else {
                debug(`Health check passed: ${uniqueId}`);
            }
        }

        for (const {uniqueId, busName} of staleItems) {
            const killed = await this._tryKillStaleProxy(busName);
            if (!killed) {
                // Non-Flatpak or couldn't kill — unregister directly
                debug(`Direct unregister for stale item: ${uniqueId}`);
                this._unregisterItem(uniqueId);
            }
            // If killed, NameOwnerChanged will fire and clean up for us
        }

        if (staleItems.length > 0) {
            debug(`Handled ${staleItems.length} stale item(s) after resume`);
            // Wait for NameOwnerChanged from killed proxies before re-scanning
            await this._delay(2000);
        }

        // Re-scan for apps that may have re-registered with new bus names
        this._seekExistingItems();
    }

    // Two-phase check: GetAll on SNI properties + GetLayout on menu.
    // Catches "half-alive" proxies where properties work but menu is broken.
    async _isItemStale(bus, itemInfo) {
        try {
            const propsResult = await new Promise((resolve, reject) => {
                bus.call(
                    itemInfo.busName,
                    itemInfo.objectPath,
                    'org.freedesktop.DBus.Properties',
                    'GetAll',
                    new GLib.Variant('(s)', ['org.kde.StatusNotifierItem']),
                    new GLib.VariantType('(a{sv})'),
                    Gio.DBusCallFlags.NONE,
                    5000,
                    this._cancellable,
                    (conn, res) => {
                        try {
                            resolve(conn.call_finish(res));
                        } catch (e) {
                            reject(e);
                        }
                    }
                );
            });

            const props = propsResult.deep_unpack()[0];
            const menuVariant = props['Menu'];
            if (menuVariant) {
                const menuPath = menuVariant.deep_unpack();
                debug(`Probing menu at ${itemInfo.busName} ${menuPath}`);
                await new Promise((resolve, reject) => {
                    bus.call(
                        itemInfo.busName,
                        menuPath,
                        'com.canonical.dbusmenu',
                        'GetLayout',
                        new GLib.Variant('(iias)', [0, 0, []]),
                        new GLib.VariantType('(u(ia{sv}av))'),
                        Gio.DBusCallFlags.NONE,
                        5000,
                        this._cancellable,
                        (conn, res) => {
                            try {
                                conn.call_finish(res);
                                resolve();
                            } catch (e) {
                                reject(e);
                            }
                        }
                    );
                });
            }

            return false;
        } catch (e) {
            debug(`Stale check failed for ${itemInfo.busName}: ${e.message}`);
            return true;
        }
    }

    async _tryKillStaleProxy(busName) {
        try {
            const bus = Gio.DBus.session;

            const pidResult = await new Promise((resolve, reject) => {
                bus.call(
                    'org.freedesktop.DBus',
                    '/org/freedesktop/DBus',
                    'org.freedesktop.DBus',
                    'GetConnectionUnixProcessID',
                    new GLib.Variant('(s)', [busName]),
                    new GLib.VariantType('(u)'),
                    Gio.DBusCallFlags.NONE,
                    2000,
                    this._cancellable,
                    (conn, res) => {
                        try {
                            resolve(conn.call_finish(res));
                        } catch (e) {
                            reject(e);
                        }
                    }
                );
            });

            const [pid] = pidResult.deep_unpack();
            if (!pid) return false;

            const cgroupFile = Gio.File.new_for_path(`/proc/${pid}/cgroup`);
            const [contents] = await cgroupFile.load_contents_async(this._cancellable);

            const cgroupText = new TextDecoder().decode(contents);
            if (!cgroupText.includes('app-flatpak-')) {
                debug(`Stale item ${busName} (PID ${pid}) is not a Flatpak proxy`);
                return false;
            }

            // Killing the zombie proxy makes the bus name vanish,
            // triggering NameOwnerChanged cleanup.
            debug(`Killing stale Flatpak proxy ${busName} (PID ${pid})`);
            GLib.spawn_command_line_async(`kill ${pid}`);
            return true;
        } catch (e) {
            debug(`Failed to check/kill stale proxy ${busName}: ${e.message}`);
            return false;
        }
    }

    // Returns whether an item was found, so callers know to stop looking.
    async _checkForSNI(busName, objectPath) {
        try {
            await this._busCall(
                busName,
                objectPath,
                'org.freedesktop.DBus.Properties',
                'Get',
                new GLib.Variant('(ss)', ['org.kde.StatusNotifierItem', 'Id']),
                '(v)',
                SNI_PROBE_TIMEOUT_MS
            );
        } catch (e) {
            // Most connections simply have no item here; a timeout under load
            // is the interesting case, so say which one we got.
            debug(`No SNI at ${busName}${objectPath}: ${e.message}`);
            return false;
        }

        this._registerIfNew(busName, objectPath);
        return true;
    }

    async RegisterStatusNotifierItemAsync(params, invocation) {
        const [service] = params;
        let busName, objectPath;

        debug(`RegisterStatusNotifierItem called with: ${service}`);

        if (service.charAt(0) === '/') {
            busName = invocation.get_sender();
            objectPath = service;
        } else if (service.includes('/')) {
            // Chromium/Electron registers as "<bus name>/<object path>".
            const slashIndex = service.indexOf('/');
            busName = await this._resolveNameOwner(service.substring(0, slashIndex), invocation);
            objectPath = service.substring(slashIndex);
        } else if (BUS_ADDRESS_REGEX.test(service)) {
            busName = await this._resolveNameOwner(service, invocation);
            objectPath = DEFAULT_ITEM_OBJECT_PATH;
        } else {
            busName = service;
            objectPath = DEFAULT_ITEM_OBJECT_PATH;
        }

        debug(`Registering item: busName=${busName}, objectPath=${objectPath}`);

        try {
            this._registerItemInternal(busName, objectPath);
            invocation.return_value(null);
        } catch (e) {
            debug(`Failed to register item: ${e.message}`);
            invocation.return_dbus_error('org.gnome.gjs.JSError.ValueError', e.message);
        }
    }

    async _resolveNameOwner(service, invocation) {
        try {
            const bus = Gio.DBus.session;
            const result = await new Promise((resolve, reject) => {
                bus.call(
                    'org.freedesktop.DBus',
                    '/org/freedesktop/DBus',
                    'org.freedesktop.DBus',
                    'GetNameOwner',
                    new GLib.Variant('(s)', [service]),
                    new GLib.VariantType('(s)'),
                    Gio.DBusCallFlags.NONE,
                    1000,
                    this._cancellable,
                    (conn, res) => {
                        try {
                            resolve(conn.call_finish(res));
                        } catch (e) {
                            reject(e);
                        }
                    }
                );
            });
            const [owner] = result.deep_unpack();
            return owner || invocation.get_sender();
        } catch (e) {
            debug(`Failed to resolve name owner for ${service}: ${e.message}`);
            return invocation.get_sender();
        }
    }

    getItemInfo(uniqueId) {
        const itemInfo = this._items.get(uniqueId);
        if (!itemInfo) return null;
        return {
            busName: itemInfo.busName,
            objectPath: itemInfo.objectPath,
            appId: itemInfo.appId,
        };
    }

    _registerItemInternal(busName, objectPath) {
        const uniqueId = `${busName}${objectPath}`;

        if (this._items.has(uniqueId)) {
            debug(`Item already registered: ${uniqueId}`);
            return;
        }

        this._items.set(uniqueId, { busName, objectPath, appId: null });

        const signalId = Gio.DBus.session.signal_subscribe(
            'org.freedesktop.DBus',
            'org.freedesktop.DBus',
            'NameOwnerChanged',
            '/org/freedesktop/DBus',
            busName,
            Gio.DBusSignalFlags.NONE,
            (conn, sender, path, iface, signal, params) => {
                const [name, oldOwner, newOwner] = params.deep_unpack();
                if (newOwner === '') {
                    debug(`Bus name ${name} disappeared, unregistering item`);
                    this._unregisterItem(uniqueId);
                }
            }
        );
        this._nameOwnerChangedIds.set(uniqueId, signalId);

        try {
            this._dbusImpl.emit_signal('StatusNotifierItemRegistered',
                new GLib.Variant('(s)', [uniqueId]));
        } catch (e) {
            debug(`Failed to emit StatusNotifierItemRegistered: ${e.message}`);
        }

        this._extension._onItemRegistered(uniqueId, busName, objectPath);
    }

    _unregisterItem(uniqueId) {
        if (!this._items.has(uniqueId)) {
            return;
        }

        this._items.delete(uniqueId);

        const signalId = this._nameOwnerChangedIds.get(uniqueId);
        if (signalId) {
            Gio.DBus.session.signal_unsubscribe(signalId);
            this._nameOwnerChangedIds.delete(uniqueId);
        }

        try {
            this._dbusImpl.emit_signal('StatusNotifierItemUnregistered',
                new GLib.Variant('(s)', [uniqueId]));
        } catch (e) {
            debug(`Failed to emit StatusNotifierItemUnregistered: ${e.message}`);
        }

        this._extension._onItemUnregistered(uniqueId);
    }

    // Remove tracking without triggering unregister — used when GNOME Shell
    // externally disposes a TrayItem (e.g. during suspend).
    _removeItemTracking(uniqueId) {
        this._items.delete(uniqueId);

        const signalId = this._nameOwnerChangedIds.get(uniqueId);
        if (signalId) {
            Gio.DBus.session.signal_unsubscribe(signalId);
            this._nameOwnerChangedIds.delete(uniqueId);
        }

        debug(`Removed tracking for externally destroyed item: ${uniqueId}`);
    }

    updateItemAppId(uniqueId, appId) {
        const itemInfo = this._items.get(uniqueId);
        if (itemInfo) {
            itemInfo.appId = appId;
            debug(`Watcher: updated appId for ${uniqueId} to ${appId}`);
        }
    }

    RegisterStatusNotifierHostAsync(_params, invocation) {
        invocation.return_dbus_error(
            'org.freedesktop.DBus.Error.NotSupported',
            'Registering additional notification hosts is not supported'
        );
    }

    get RegisteredStatusNotifierItems() {
        return Array.from(this._items.keys());
    }

    get IsStatusNotifierHostRegistered() {
        return true;
    }

    get ProtocolVersion() {
        return 0;
    }

    destroy() {
        debug('Destroying StatusNotifierWatcher');

        this._cancellable.cancel();

        if (this._healthCheckTimeoutId) {
            GLib.source_remove(this._healthCheckTimeoutId);
            this._healthCheckTimeoutId = 0;
        }

        for (const id of this._pendingDelayIds)
            GLib.source_remove(id);
        this._pendingDelayIds.clear();

        for (const id of this._rescanTimeoutIds)
            GLib.source_remove(id);
        this._rescanTimeoutIds.clear();

        try {
            this._dbusImpl.emit_signal('StatusNotifierHostUnregistered', null);
        } catch (e) {
        }

        for (const signalId of this._nameOwnerChangedIds.values())
            Gio.DBus.session.signal_unsubscribe(signalId);
        this._nameOwnerChangedIds.clear();

        if (this._ownNameId) {
            Gio.DBus.session.unown_name(this._ownNameId);
            this._ownNameId = 0;
        }

        this._dbusImpl.unexport();
        this._dbusImpl = null;

        this._items.clear();
    }
}

export default class StatusTrayExtension extends Extension {
    enable() {
        debug('Extension enabling...');

        this._settings = this.getSettings();

        this._items = new Map();

        this._reorderTimeoutId = null;

        this._iconStrip = null;
        // Kept while the strip is torn down and rebuilt, e.g. when the last
        // overflowed app quits and another starts.
        this._iconStripExpanded = false;

        // Claim the watcher name early, since apps starting alongside the shell
        // may look for it only once. Discovery is async, so nothing reaches
        // _onItemRegistered before enable() returns.
        this._watcher = new StatusNotifierWatcher(this);

        this._settings.connectObject(
            'changed::disabled-apps', () => {
                debug('disabled-apps setting changed');
                this._refreshItems();
            },
            'changed::icon-mode', () => {
                debug('icon-mode setting changed');
                this._refreshIconStyles();
            },
            'changed::icon-size', () => {
                debug('icon-size setting changed');
                this._refreshIconSizes();
            },
            'changed::icon-padding', () => {
                debug('icon-padding setting changed');
                this._refreshPadding();
            },
            'changed::icon-overrides', () => {
                debug('icon-overrides setting changed');
                this._refreshIcons();
            },
            'changed::icon-effect-overrides', () => {
                debug('icon-effect-overrides setting changed');
                this._refreshIconStyles();
            },
            'changed::icon-fallback-overrides', () => {
                debug('icon-fallback-overrides setting changed');
                this._refreshIcons();
            },
            'changed::app-order', () => {
                debug('app-order setting changed');
                this._reorderItems();
            },
            'changed::title-aliases', () => {
                debug('title-aliases setting changed');
                for (const trayItem of this._items.values()) {
                    if (trayItem._resolveAppId)
                        trayItem._resolveAppId();
                }
                this._refreshItems();
            },
            'changed::panel-position', () => {
                debug('panel-position setting changed');
                this._reparentAll();
            },
            'changed::overflow-enabled', () => {
                debug('overflow-enabled setting changed');
                this._applyOverflow();
            },
            'changed::overflow-inline-count', () => {
                debug('overflow-inline-count setting changed');
                this._applyOverflow();
            },
            'changed::overflow-icon-style', () => {
                debug('overflow-icon-style setting changed');
                this._applyOverflow();
            },
            'changed::overflow-custom-icon', () => {
                debug('overflow-custom-icon setting changed');
                this._applyOverflow();
            },
            'changed::overflow-mode', () => {
                debug('overflow-mode setting changed');
                this._applyOverflow();
            },
            'changed::overflow-strip-width', () => {
                debug('overflow-strip-width setting changed');
                this._applyOverflow();
            },
            this
        );

        // Mutter keeps one keybinding per name for the whole shell, and other
        // extensions also register 'toggle-menu', where 2.12 and earlier kept
        // the shortcut. Move a shortcut set there to the prefixed key.
        const oldShortcut = this._settings.get_user_value('toggle-menu');
        if (oldShortcut) {
            this._settings.set_value('status-tray-toggle-menu', oldShortcut);
            this._settings.reset('toggle-menu');
        }

        // POPUP is required for the toggle to close the menu again: without it
        // the shortcut is swallowed while a popup menu holds the grab.
        Main.wm.addKeybinding(
            'status-tray-toggle-menu',
            this._settings,
            Meta.KeyBindingFlags.IGNORE_AUTOREPEAT,
            Shell.ActionMode.NORMAL | Shell.ActionMode.OVERVIEW | Shell.ActionMode.POPUP,
            () => this._keyboardTarget()?.toggleMenuWithKeyFocus()
        );

        // Kick off async theme-chain precompute so icon lookups use the full
        // inheritance chain without any sync file IO on the first lookup.
        precomputeThemeChain(St.Settings.get().gtk_icon_theme).catch(e => {
            debug(`Theme chain precompute failed: ${e.message}`);
        });

        debug('Extension enabled');
    }

    disable() {
        debug('Extension disabling...');

        Main.wm.removeKeybinding('status-tray-toggle-menu');

        if (this._watcher) {
            this._watcher.destroy();
            this._watcher = null;
        }

        if (this._reorderTimeoutId) {
            GLib.source_remove(this._reorderTimeoutId);
            this._reorderTimeoutId = null;
        }

        this._settings.disconnectObject(this);
        this._settings = null;

        this._destroyOverflowButton();
        this._destroyIconStrip();

        for (const [key, item] of this._items) {
            item._destroyedInternally = true;
            item.destroy();
        }
        this._items.clear();

        _sniInterfaceInfo = null;
        resetThemeChain();

        debug('Extension disabled');
    }

    _onItemRegistered(uniqueId, busName, objectPath) {
        debug(`Item registered: ${uniqueId}`);

        const disabledApps = this._settings.get_strv('disabled-apps');
        const extractedAppId = this._extractAppId(uniqueId);

        const itemInfo = this._watcher?.getItemInfo(uniqueId);
        const storedAppId = itemInfo?.appId;

        if (disabledApps.includes(extractedAppId)) {
            debug(`Skipping disabled app: ${extractedAppId}`);
            return;
        }
        if (storedAppId && disabledApps.includes(storedAppId)) {
            debug(`Skipping disabled app (stored): ${storedAppId}`);
            return;
        }

        if (this._items.has(uniqueId)) {
            debug(`Item already exists: ${uniqueId}`);
            return;
        }

        const trayItem = new TrayItem(busName, objectPath, this._settings);
        this._items.set(uniqueId, trayItem);

        trayItem.connect('appid-resolved', (item, resolvedAppId) => {
            if (this._watcher)
                this._watcher.updateItemAppId(uniqueId, resolvedAppId);
            this._refreshItems();
            // App ID often arrives after the item is already in the panel;
            // re-apply app-order once we can match against it.
            this._scheduleReorder();
        });

        trayItem.connect('passive-changed', () => {
            if (!trayItem._isPassive && !trayItem._inPanel)
                this._placeItem(trayItem);
            this._applyOverflow();
        });

        // Our own code marks each TrayItem it destroys, so this runs when
        // something else does it: in practice the shell destroying the panel
        // at shutdown, without disabling extensions first. Only forget the
        // item. Laying the overflow out again would rearrange a panel that is
        // being destroyed (#42).
        trayItem.connect('destroy', () => {
            if (!trayItem._destroyedInternally && this._items.has(uniqueId)) {
                debug(`TrayItem externally destroyed: ${uniqueId}`);
                this._items.delete(uniqueId);
                if (this._watcher)
                    this._watcher._removeItemTracking(uniqueId);
            }
        });
    }

    // An item joins the panel the first time it shows, not when its app
    // registers it. By then it has read the app's properties, so its status
    // area role names the app rather than the app's unique bus name. A bus
    // name changes every time the app restarts, and extensions that remember
    // roles, such as Top Bar Organizer, kept each one for good (#45).
    _placeItem(trayItem) {
        trayItem._inPanel = true;

        // An app that gives no usable ID is still known by its bus name.
        const appId = trayItem._appId;
        const role = appId.startsWith(':') ? 'StatusTray-Item' : `StatusTray-${appId}`;

        const box = this._panelBox();
        const areaKey = this._freeStatusAreaKey(role);
        const boxName = this._panelBoxName();
        const slot = this._managedBase(box) + this._calculatePosition(appId, box);
        Main.panel.addToStatusArea(areaKey, trayItem, slot, boxName);
        debug(`Added TrayItem: ${appId} as ${areaKey} at slot ${slot} (${boxName} box)`);
        this._scheduleReorder();
    }

    _onItemUnregistered(uniqueId) {
        debug(`Item unregistered: ${uniqueId}`);

        const trayItem = this._items.get(uniqueId);
        if (!trayItem) {
            // Already cleaned up (e.g. by the destroy signal handler)
            debug(`Item ${uniqueId} already removed`);
            return;
        }

        this._items.delete(uniqueId);
        trayItem._destroyedInternally = true;
        trayItem.destroy();
        debug(`Removed TrayItem: ${uniqueId}`);
        this._applyOverflow();
    }

    _refreshItems() {
        const disabledApps = this._settings.get_strv('disabled-apps');

        for (const [key, item] of this._items) {
            const appId = item._appId;
            if (disabledApps.includes(appId)) {
                debug(`Removing disabled item: ${appId}`);
                if (this._watcher) {
                    this._watcher.updateItemAppId(key, appId);
                }
                item._destroyedInternally = true;
                item.destroy();
                this._items.delete(key);
            }
        }

        let itemsAdded = false;
        if (this._watcher) {
            for (const uniqueId of this._watcher.RegisteredStatusNotifierItems) {
                if (!this._items.has(uniqueId)) {
                    const itemInfo = this._watcher.getItemInfo(uniqueId);
                    if (itemInfo) {
                        this._onItemRegistered(uniqueId, itemInfo.busName, itemInfo.objectPath);
                        itemsAdded = true;
                    }
                }
            }
        }

        if (itemsAdded)
            this._scheduleReorder();
        this._applyOverflow();
    }

    _refreshIconStyles() {
        for (const [key, item] of this._items) {
            item._applySymbolicStyle();
        }
        this._applyOverflow();
    }

    _refreshIconSizes() {
        for (const [, item] of this._items) {
            item._applyIconSize();
        }
        this._applyOverflow();
    }

    _refreshPadding() {
        for (const [, item] of this._items)
            _applyIconPadding(item, this._settings);
        if (this._overflowButton)
            _applyIconPadding(this._overflowButton, this._settings);
        if (this._iconStrip)
            this._iconStrip.refreshPadding();
    }

    _refreshIcons() {
        const overrides = this._settings.get_value('icon-overrides').deep_unpack();
        for (const [key, item] of this._items) {
            // Only update items that have an override or were previously
            // showing one (override removed).  Re-running _updateIcon on
            // unrelated items can cause stale IconThemePath lookups to fail
            // (especially for Electron/Flatpak apps with temp directories).
            if (overrides[item._appId] || item._usingOverrideIcon)
                item._updateIcon();
        }
        this._applyOverflow();
    }

    _scheduleReorder() {
        if (this._reorderTimeoutId)
            GLib.source_remove(this._reorderTimeoutId);

        this._reorderTimeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 100, () => {
            this._reorderTimeoutId = null;
            this._reorderItems();
            return GLib.SOURCE_REMOVE;
        });
    }

    _extractAppId(key) {
        // Key format: "busName/objectPath" or "busName"
        // Try to get meaningful ID from object path
        const slashIndex = key.indexOf('/');
        if (slashIndex > 0) {
            const objectPath = key.substring(slashIndex);
            const pathParts = objectPath.split('/').filter(p => p.length > 0);
            if (pathParts.length > 0) {
                const lastPart = pathParts[pathParts.length - 1];
                if (lastPart !== 'StatusNotifierItem' && lastPart !== 'item') {
                    return lastPart;
                }
            }
        }
        // Fallback to bus name portion
        return slashIndex > 0 ? key.substring(0, slashIndex) : key;
    }

    // addToStatusArea throws on a role already in use, as when two items
    // share an app ID, so later ones take a numbered key.
    _freeStatusAreaKey(base) {
        let areaKey = base;
        let counter = 2;
        while (Main.panel.statusArea[areaKey]) {
            areaKey = `${base}-${counter}`;
            counter++;
        }
        return areaKey;
    }

    _keyboardTarget() {
        // _items is kept in panel order by _reorderItems, so the first match is
        // the leftmost icon. With overflow-inline-count at 0 every item is
        // hidden and the loop falls through to the overflow button, which is
        // then the only visible tray element. Icons in the icon strip stay
        // visible while the strip is shut, so they fall through to the strip
        // button, which opens the strip for them.
        for (const trayItem of this._items.values()) {
            if (trayItem._isPassive)
                continue;
            if (this._iconStrip?.holds(trayItem))
                continue;
            const container = trayItem.container;
            if (container.visible)
                return trayItem;
        }
        return this._iconStrip ?? this._overflowButton;
    }

    /**
     * Which top bar box the user has chosen for the tray. Defaults to the
     * historical 'right' if the value is ever unset or unrecognised.
     */
    _panelBoxName() {
        const name = this._settings?.get_string('panel-position') ?? 'right';
        return (name === 'left' || name === 'center') ? name : 'right';
    }

    /** The St.BoxLayout matching _panelBoxName(). */
    _panelBox() {
        switch (this._panelBoxName()) {
        case 'left':
            return Main.panel._leftBox ?? Main.panel._rightBox;
        case 'center':
            return Main.panel._centerBox ?? Main.panel._rightBox;
        default:
            return Main.panel._rightBox;
        }
    }

    /**
     * Index in `box` where our block of managed items starts.
     *
     * The right box is ours from slot 0 by long-standing behaviour, so items
     * keep landing leftmost there. The left and centre boxes already hold the
     * Activities button and the clock, so an empty tray appends instead of
     * shoving itself in front of them. Once we do hold slots in a box, the
     * first one we occupy is the base, which keeps the block contiguous as
     * items come and go.
     */
    _managedBase(box) {
        const children = box.get_children();
        let first = -1;
        for (const trayItem of this._items.values()) {
            const idx = children.indexOf(trayItem.container);
            if (idx !== -1 && (first === -1 || idx < first))
                first = idx;
        }
        if (first !== -1)
            return first;
        return this._panelBoxName() === 'right' ? 0 : children.length;
    }

    /**
     * Move every managed item into the currently configured box.
     *
     * addToStatusArea binds an indicator to its box at insert time, so there
     * is no reparent short of tearing the items down and letting the watcher
     * hand them back. The watcher keeps its registrations (the destroys are
     * flagged internal), so _refreshItems re-adds the same set into the new
     * box.
     */
    _reparentAll() {
        if (!this._watcher)
            return;

        debug(`Reparenting tray into ${this._panelBoxName()} box`);

        this._destroyOverflowButton();
        this._destroyIconStrip();

        for (const [, item] of this._items) {
            item._destroyedInternally = true;
            item.destroy();
        }
        this._items.clear();

        this._refreshItems();
    }

    /**
     * Where a new item goes within our block in `box`, counted from the
     * block's first slot. Items with no app-order entry, including ones
     * still known only by bus name, go first; _reorderItems places them
     * once their app ID resolves.
     *
     * A listed item goes after every item already in the box that app-order
     * puts before it. Its app-order index can't be used directly: app-order
     * also lists apps that aren't running, so base + index can land among
     * GNOME's own indicators or past them, and _managedBase then takes that
     * slot as the base for every later item. Moving the tray back into the
     * right box did exactly that, because the items came back with their app
     * IDs already known.
     *
     * @param {string} appId
     * @param {St.BoxLayout} box
     */
    _calculatePosition(appId, box) {
        // Bus names are ephemeral and shouldn't be used for ordering
        if (appId.startsWith(':'))
            return 0;

        const validOrder = this._settings.get_strv('app-order')
            .filter(id => !id.startsWith(':'));
        const orderIndex = validOrder.indexOf(appId);
        if (orderIndex === -1)
            return 0;

        let position = 0;
        for (const trayItem of this._items.values()) {
            const container = trayItem.container;
            if (container.get_parent() !== box)
                continue;
            const otherIndex = validOrder.indexOf(trayItem._appId);
            if (otherIndex !== -1 && otherIndex <= orderIndex)
                position++;
        }
        return position;
    }

    /**
     * Reorder tray items in the panel based on current app-order setting.
     * Repositions existing widgets in the panel box rather than destroying
     * and recreating them, which avoids a visible flash of all icons.
     */
    _reorderItems() {
        if (!this._watcher) return;

        debug('_reorderItems called');

        const appOrder = this._settings.get_strv('app-order');

        // Build desired order from current items
        const entries = [];
        for (const [uniqueId, trayItem] of this._items) {
            entries.push({ uniqueId, trayItem, appId: trayItem._appId });
        }

        entries.sort((a, b) => {
            const aIndex = appOrder.indexOf(a.appId);
            const bIndex = appOrder.indexOf(b.appId);
            if (aIndex !== -1 && bIndex !== -1) return aIndex - bIndex;
            if (aIndex !== -1) return -1;
            if (bIndex !== -1) return 1;
            return 0;
        });

        // Always reposition panel widgets — Map key order can match while
        // box child indices still differ (e.g. after late appid-resolved).
        // Slots are relative to where our block starts: in the left and centre
        // boxes index 0 belongs to the Activities button or the clock, so
        // laying out from a fixed 0 would interleave us with them.
        // Only items in the box take a slot: icons in the icon strip aren't
        // in it, and counting them could run past the end of the box.
        const box = this._panelBox();
        let slot = this._managedBase(box);
        for (const { trayItem } of entries) {
            const container = trayItem.container;
            if (container.get_parent() === box) {
                box.set_child_at_index(container, slot++);
            }
        }

        // Rebuild the Map in the new order
        const reordered = new Map();
        for (const { uniqueId, trayItem } of entries) {
            reordered.set(uniqueId, trayItem);
        }
        this._items = reordered;

        debug(`Reordered ${entries.length} items without recreation`);
        this._applyOverflow();
    }

    /**
     * Apply the "overflow" feature: when enabled and the number of tray items
     * exceeds the user's inline limit, the excess items are hidden in place
     * and an OverflowButton (anchored at the rightmost slot of our tray range)
     * presents them as submenu rows. In the 'strip' overflow-mode they go to
     * the icon strip instead (see _applyIconStrip). Safe to call at any time;
     * idempotent.
     */
    _applyOverflow() {
        if (!this._settings)
            return;

        const enabled = this._settings.get_boolean('overflow-enabled');
        const inlineCount = Math.max(0, this._settings.get_int('overflow-inline-count'));

        // Passive items aren't visible to the user; exclude them from slot
        // accounting so they don't push real items into the overflow popup,
        // and so tearDown's blanket .show() doesn't reveal them.
        const entries = [...this._items.values()].filter(t => !t._isPassive);
        const box = this._panelBox();

        // Anchoring the button is NOT the same accounting as the filter above.
        // _reorderItems hands a panel slot to every managed item, passive ones
        // included, so `entries.length` lands the button to the left of real
        // icons as soon as one passive item exists. Anchor just past the last
        // managed container actually in the box instead.
        const slotAfterManagedItems = () => {
            const children = box.get_children();
            let last = -1;
            for (const trayItem of this._items.values())
                last = Math.max(last, children.indexOf(trayItem.container));
            // Nothing of ours parented yet: fall back to the block's base, so
            // an early call can't drop the button in front of the Activities
            // button or the clock.
            return last === -1 ? this._managedBase(box) : last + 1;
        };

        const tearDown = () => {
            // Reveal everything we manage; destroy the overflow button or the
            // icon strip.
            this._destroyIconStrip();
            for (const trayItem of entries) {
                const container = trayItem.container;
                container.show();
            }
            this._destroyOverflowButton();
        };

        if (!enabled || entries.length <= inlineCount) {
            tearDown();
            return;
        }

        const inline = entries.slice(0, inlineCount);
        const overflowed = entries.slice(inlineCount);

        if (this._settings.get_string('overflow-mode') === 'strip') {
            this._applyIconStrip(inline, overflowed, box, slotAfterManagedItems);
            return;
        }
        this._destroyIconStrip();

        for (const trayItem of inline) {
            const container = trayItem.container;
            container.show();
        }
        for (const trayItem of overflowed) {
            const container = trayItem.container;
            container.hide();
        }

        if (!this._overflowButton) {
            this._overflowButton = new OverflowButton(this.path, this._settings);
            const areaKey = this._freeStatusAreaKey('StatusTray-Overflow');
            this._overflowAreaKey = areaKey;
            Main.panel.addToStatusArea(areaKey, this._overflowButton, slotAfterManagedItems(), this._panelBoxName());
        } else {
            // icon-mode may have changed since last apply; re-pick asset.
            this._overflowButton.updateOverflowIcon();
        }

        // Keep the overflow button at the rightmost slot relative to our
        // managed items (hidden and passive containers still occupy a slot).
        const overflowContainer = this._overflowButton.container;
        if (overflowContainer.get_parent() === box) {
            box.set_child_at_index(overflowContainer, slotAfterManagedItems());
        }

        this._overflowButton.setOverflowedItems(overflowed);
    }

    /**
     * The 'strip' overflow-mode. The overflowed items leave the panel box for
     * the strip of an IconStripButton, which sits after the inline items.
     * The 'menu' mode never comes here, so it never moves an item out of the
     * box.
     *
     * @param {TrayItem[]} inline
     * @param {TrayItem[]} overflowed
     * @param {St.BoxLayout} box
     * @param {Function} slotAfterManagedItems
     */
    _applyIconStrip(inline, overflowed, box, slotAfterManagedItems) {
        this._destroyOverflowButton();

        // The 'menu' mode hides its overflowed items in place.
        for (const trayItem of [...inline, ...overflowed]) {
            const container = trayItem.container;
            container.show();
        }

        if (!this._iconStrip) {
            this._iconStrip = new IconStripButton(
                this._settings, this._panelBoxName(), this._iconStripExpanded);
            const areaKey = this._freeStatusAreaKey('StatusTray-Strip');
            Main.panel.addToStatusArea(areaKey, this._iconStrip, slotAfterManagedItems(), this._panelBoxName());
            // The panel registers the chevron's placeholder menu with its menu
            // manager. On GNOME 50 the manager then watches the chevron's
            // events for good, and a click on the chevron leaves the strip's
            // menus opening on hover. The placeholder never shows anything,
            // so take it out.
            Main.panel.menuManager.removeMenu(this._iconStrip.menu);
            box.insert_child_above(this._iconStrip.view, this._iconStrip.container);
        }

        this._iconStrip.setItems(overflowed);

        // Items going in and out of the strip leave the box out of order, so
        // lay out our block again: the items still in the box, the chevron,
        // then the strip. Each goes after the one before it, since moving one
        // shifts the indices of the rest. The chevron gives the block a start
        // even when every item is in the strip.
        const block = [
            ...[...this._items.values()].map(trayItem => trayItem.container),
            this._iconStrip.container,
            this._iconStrip.view,
        ].filter(actor => actor.get_parent() === box);
        if (block.length === 0)
            return;
        const children = box.get_children();
        const base = Math.min(...block.map(actor => children.indexOf(actor)));
        box.set_child_at_index(block[0], base);
        for (let i = 1; i < block.length; i++)
            box.set_child_above_sibling(block[i], block[i - 1]);
    }

    _destroyOverflowButton() {
        if (!this._overflowButton)
            return;
        this._overflowButton.destroy();
        this._overflowButton = null;
    }

    /** Destroys the icon strip, which first hands its icons back to the panel. */
    _destroyIconStrip() {
        if (!this._iconStrip)
            return;
        this._iconStripExpanded = this._iconStrip.expanded;
        this._iconStrip.destroy();
        this._iconStrip = null;
    }
}
