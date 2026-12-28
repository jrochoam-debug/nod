#!/bin/bash
set -euo pipefail
echo 'KERNEL=="kvm", GROUP="kvm", MODE="0666", OPTIONS+="static_node=kvm"' | sudo tee /etc/udev/rules.d/99-kvm4all.rules >/dev/null
sudo udevadm control --reload-rules
sudo udevadm trigger --name-match=kvm
sudo apt-get update -qq -o Acquire::Retries=3
sudo apt-get install -y -qq -o Acquire::Retries=3 qemu-system-x86 qemu-utils ovmf xfsprogs >/dev/null
sudo rm -rf /usr/local/lib/android /usr/share/dotnet /opt/ghc /usr/local/.ghcup &
df -h / /mnt | cat
sudo mkdir -p /probe /opt/probe-assets
sudo chown "$USER" /probe /opt/probe-assets
sudo truncate -s 60G /opt/probe.img
sudo mkfs.xfs -q /opt/probe.img
sudo mount -o loop /opt/probe.img /probe
sudo chown "$USER" /probe
fetch() {
  mkdir -p "/opt/probe-assets/$1"
  if [ -n "${2:-}" ]; then
    gh release download "nod-v$1" --repo n8n-io/nod --pattern 'nod-Runtime-linux-x64-*.tar.gz' --output "/opt/probe-assets/$1.tar.gz"
    tar -xzf "/opt/probe-assets/$1.tar.gz" -C "/opt/probe-assets/$1"
  else
    gh release download "nod-v$1" --repo n8n-io/nod --pattern 'nod-Runtime-linux-x64-*.tar.gz' --output - | tar -xz -C "/opt/probe-assets/$1"
  fi
  cat "/opt/probe-assets/$1/manifest.json"
}
fetch "$PROBE_PACK_VERSION" "${PROBE_KEEP_PACK:-}"
if [ -n "${PROBE_OLD_VERSION:-}" ]; then fetch "$PROBE_OLD_VERSION"; fi
wait
qemu-system-x86_64 --version | head -1
ls -l /dev/kvm
df -h / /probe | cat
