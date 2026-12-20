#!/bin/bash
set -euo pipefail
root=$(CDPATH='' cd "$(dirname "$0")" && pwd)
exec "$root/SuperDot.command" "$@"
