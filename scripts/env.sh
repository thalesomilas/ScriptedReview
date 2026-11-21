# source scripts/env.sh  — portable Node on PATH (Git Bash)
export PATH="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)/.tools/node-v24.22.3-win-x64:$PATH"
