#!/usr/bin/env bash
set -a
[ -f "$HOME/.cluster/node.env" ] && . "$HOME/.cluster/node.env"
set +a
export PATH="$HOME/.local/bin:/opt/local/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
cd "$HOME/apps/cluster-agent" || exit 1
exec "__NODE_BIN__" "$HOME/apps/cluster-agent/index.js"
