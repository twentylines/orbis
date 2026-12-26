# Navigation and app windows

The dock switches between full pages with ordinary browser URLs and Back and Forward navigation. Home and the Orbis wordmark return to the workspace. On larger screens, app windows can stay open while you switch sections. The system bar and dock remain available. Section transitions follow the direction of travel and respect reduced motion.

Choose **Settings → Customisation → Menu bar** to change how navigation behaves. **Compact on scroll** folds the bar as you move down a page. **Always expanded** keeps it open. **Auto-hide** starts compact, including on Home. Hover, tap or focus the compact button to show navigation. The up button appears after you scroll and returns the current pane to the top.

## Opening an app

On viewports at least 1100 pixels wide and 640 pixels high, Orbis can open a running web app in a desktop window. Use the app's opening preference to choose a window or a browser tab. A window uses a sandboxed frame and adds move, resize, snap, maximize, minimize and close controls. A smaller viewport uses the normal details page and direct app links. Desktop controls return when the viewport is large enough again.

An app window needs a compatible address on a separate origin. An HTTPS dashboard needs an HTTPS frame. Apps that disallow framing or require a different sign-in flow can be opened in their own browser tab. If an address refuses a connection or the page stalls, the window offers a retry or direct connection. App launch follows the current LAN, custom-domain or Tailscale access mode. Tailscale sessions require a verified private app address.

For apps with a published web port that cannot be framed directly, Orbis can open a temporary window on a separate port. This requires an operator account on the server’s local network. The app may see the server’s address, so any local password exemptions, trusted networks or IP bans may apply to the server. Use a direct tab if those rules must apply to the individual device. Signing out of Orbis closes access through the temporary port.

## Keeping work open

Moving, resizing, docking or minimizing an app keeps its running frame and current document. Changes in the app remain in that frame until it is closed or the dashboard itself is reloaded. Save work in the app before closing its window or reloading Orbis. Closing a window leaves the underlying app service running. Settings forms retain their current state through viewport resizing.

Minimized apps appear in a separate dock pill on the same bottom row as navigation. Navigation contracts to icons once four apps are minimized. Restoring a minimized app returns to its current document. Each icon provides its app name to assistive technology. Keyboard focus and reduced motion remain available through window and dock transitions.
