{ pkgs ? import <nixpkgs> { } }:

# Jam Elato RTC environment. Node 22 is the runtime (the server runs with
# --experimental-strip-types, TS without a build step), pnpm for packages.
# WebSocket is hand-rolled on node:http, so the server has no dependencies.
pkgs.mkShell {
  packages = with pkgs; [
    nodejs_22
    pnpm
  ];
  shellHook = ''
    echo "jam-elato-rtc environment ready"
    echo "  pnpm install"
    echo "  pnpm run dev     # vite + signaling on /sig (dev mode, one port)"
    echo "  pnpm start       # prod server: dist/ + signaling"
  '';
}
