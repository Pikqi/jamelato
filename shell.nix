{ pkgs ? import <nixpkgs> { } }:

# Okruženje za Jam Elato RTC. Node 22 je runtime (server se pokreće sa
# --experimental-strip-types, TS bez build koraka), pnpm za pakete.
# WebSocket je ručno na node:http, pa server nema zavisnosti.
pkgs.mkShell {
  packages = with pkgs; [
    nodejs_22
    pnpm
  ];
  shellHook = ''
    echo "jam-elato-rtc okruženje spremno"
    echo "  pnpm install"
    echo "  pnpm run dev     # signalizacija + vite (dev način)"
    echo "  pnpm start       # signalizacija (prod način, servira dist/)"
  '';
}
