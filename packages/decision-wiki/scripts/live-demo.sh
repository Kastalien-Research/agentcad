#!/usr/bin/env bash
set -eu
exec node "$(dirname "$0")/live-demo.ts"
