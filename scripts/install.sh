#!/bin/sh
# Baton installer for Linux (PC & Termux) and macOS
# Usage: curl -fsSL https://raw.githubusercontent.com/mxgamecoder/baton/main/scripts/install.sh | sh
set -eu

version=0.4.11
os=$(uname -s | tr '[:upper:]' '[:lower:]')
arch=$(uname -m)
case "$arch" in
  x86_64|amd64) arch=x64 ;;
  aarch64|arm64) arch=arm64 ;;
  *) echo "Unsupported architecture: $arch" >&2; exit 1 ;;
esac
case "$os" in
  linux|darwin) ;;
  *) echo "Unsupported OS: $os" >&2; exit 1 ;;
esac

asset="baton-$version-$os-$arch.zip"
url="https://github.com/mxgamecoder/baton/releases/download/v$version/$asset"
tmp="${TMPDIR:-/tmp}/$asset"
home_dir="${HOME:-$HOME}"
runtime="$home_dir/.baton/runtime/$version"
bin_dir="$home_dir/.baton/bin"

echo "Downloading baton $version ($os-$arch)..."
if command -v curl >/dev/null 2>&1; then
  curl -fsSL "$url" -o "$tmp"
elif command -v wget >/dev/null 2>&1; then
  wget -qO "$tmp" "$url"
else
  echo "Need curl or wget to download baton." >&2
  exit 1
fi

mkdir -p "$runtime" "$bin_dir"
if ! command -v unzip >/dev/null 2>&1; then
  if command -v pkg >/dev/null 2>&1; then
    echo "Installing unzip (Termux)..."
    pkg install -y unzip
  else
    echo "unzip is required to extract baton." >&2
    exit 1
  fi
fi
unzip -oq "$tmp" -d "$runtime"
rm -f "$tmp"

package="$runtime/baton-$version-$os-$arch"
[ -d "$package" ] || package="$runtime"
for name in baton opencode; do
  cp -f "$package/$name" "$bin_dir/$name"
  chmod +x "$bin_dir/$name"
done
if [ -d "$package/plugin" ]; then
  rm -rf "$bin_dir/plugin"
  cp -r "$package/plugin" "$bin_dir/plugin"
fi

profile="$home_dir/.profile"
case ":$PATH:" in
  *":$bin_dir:"*) ;;
  *)
    if ! grep -Fq "$bin_dir" "$profile" 2>/dev/null; then
      printf '\n# baton (Lumora)\nexport PATH="%s:$PATH"\n' "$bin_dir" >> "$profile"
    fi
    ;;
esac
export PATH="$bin_dir:$PATH"

echo ''
echo 'Baton installed under Lumora. Next steps:'
echo '  cd your-project; baton              # auto-links Lumora + opens Alex + Nova'
echo '  baton login                         # link Lumora + auto Raw AI + start'
echo '  baton models                        # Lumora Raw AI models (rawai/rawai)'
echo '  baton sync                          # sync workspace with baton.lumorapp.app'
echo '  baton link                          # local / HTTPS URL for phone access'
echo '  (restart your shell if baton is not found yet)'
echo ''
echo 'GitHub: https://github.com/mxgamecoder/baton'
echo 'Web:    https://baton.lumorapp.app'
