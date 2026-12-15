#!/usr/bin/env bash
# Compute, print, verify or update the SHA-256 of the plugin tarball that `npm run package` builds.
#
# Usage:
#   scripts/checksum.sh                 # build the tarball if it is missing, print its sha256
#   scripts/checksum.sh --no-build      # never build; fail when the tarball is missing (combine with --verify / --update)
#   scripts/checksum.sh --verify        # exit 0 when artifacthub-pkg.yml carries this sha256
#   scripts/checksum.sh --update        # write this sha256 into artifacthub-pkg.yml
#   scripts/checksum.sh --help
#
# The tarball name comes from the `name` and `version` of package.json, the same two fields the
# Headlamp plugin toolchain uses, so the script and `npm run package` always agree on the file.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
readonly ROOT
readonly PACKAGE_JSON="${ROOT}/package.json"
readonly ARTIFACTHUB_PKG="${ROOT}/artifacthub-pkg.yml"
readonly CHECKSUM_KEY="headlamp/plugin/archive-checksum: "

log() {
  echo "scripts/checksum.sh: ${*}" >&2
}

# Prints the value recorded for the checksum key in artifacthub-pkg.yml: the part of the first
# non-comment line that starts with the key (after its indentation) that follows the key. Prints
# nothing when the file has no such line.
recorded_checksum() {
  awk -v key="${CHECKSUM_KEY}" '
    {
      line = $0
      sub(/^[ \t]*/, "", line)
      if (line !~ /^#/ && index(line, key) == 1) {
        print substr(line, length(key) + 1)
        exit
      }
    }
  ' "${ARTIFACTHUB_PKG}"
}

usage() {
  cat <<'EOF_HELP'
Compute, print, verify or update the SHA-256 of the plugin tarball that `npm run package` builds.

Usage:
  scripts/checksum.sh                 # build the tarball if it is missing, print its sha256
  scripts/checksum.sh --no-build      # never build; fail when the tarball is missing (combine with --verify / --update)
  scripts/checksum.sh --verify        # exit 0 when artifacthub-pkg.yml carries this sha256
  scripts/checksum.sh --update        # write this sha256 into artifacthub-pkg.yml
  scripts/checksum.sh --help

The tarball name comes from the `name` and `version` of package.json, the same two fields the
Headlamp plugin toolchain uses, so the script and `npm run package` always agree on the file.
EOF_HELP
}

json_field() {
  # Prints a top-level field of package.json. Reads Node.js, the runtime the project pins.
  PACKAGE_JSON_PATH="${PACKAGE_JSON}" PACKAGE_JSON_FIELD="${1}" \
    node -p 'JSON.parse(require("fs").readFileSync(process.env.PACKAGE_JSON_PATH, "utf8"))[process.env.PACKAGE_JSON_FIELD]' 2>/dev/null
}

mode="print"      # print | verify | update
build_missing="yes" # --no-build: never build; fail when the tarball is missing
for arg in "$@"; do
  case "${arg}" in
    --no-build) build_missing="no" ;;
    --verify) mode="verify" ;;
    --update) mode="update" ;;
    -h | --help)
      usage
      exit 0
      ;;
    *)
      log "unknown argument: ${arg}"
      usage >&2
      exit 2
      ;;
  esac
done

cd "${ROOT}"

if [[ ! -f "${PACKAGE_JSON}" ]]; then
  log "${PACKAGE_JSON} not found."
  exit 1
fi
name="$(json_field name)"
version="$(json_field version)"
if [[ -z "${name}" || -z "${version}" ]]; then
  log "could not read name and version from ${PACKAGE_JSON}."
  exit 1
fi

# The toolchain replaces "@" and "/" in the name; this project's name has neither, but keep the
# same rule so a renamed package still matches.
tarball="${name//@/}"
tarball="${tarball//\//-}"
tarball="${ROOT}/${tarball}-${version}.tar.gz"

build_tarball() {
  log "building ${tarball##*/} with npm run package."
  # The toolchain's package command reads dist/main.js, so build first.
  # A stale tarball of the same version stops it, so remove that one file.
  rm -f "${tarball}"
  npm run build
  npm run package
}

if [[ ! -f "${tarball}" ]]; then
  if [[ "${build_missing}" == "no" ]]; then
    log "${tarball##*/} not found. Run 'npm run build && npm run package' or scripts/checksum.sh first."
    exit 1
  fi
  build_tarball
fi

if command -v sha256sum >/dev/null 2>&1; then
  checksum="$(sha256sum "${tarball}")"
  checksum="${checksum%% *}"
else
  # macOS has shasum instead of sha256sum.
  checksum="$(shasum -a 256 "${tarball}")"
  checksum="${checksum%% *}"
fi

if [[ ! "${checksum}" =~ ^[0-9a-f]{64}$ ]]; then
  log "could not compute the sha256 of ${tarball}."
  exit 1
fi

echo "${checksum}"

case "${mode}" in
  print) ;;
  verify | update)
    if [[ ! -f "${ARTIFACTHUB_PKG}" ]]; then
      log "${ARTIFACTHUB_PKG} not found."
      exit 1
    fi
    recorded="$(recorded_checksum)"
    if [[ -z "${recorded}" ]]; then
      log "${ARTIFACTHUB_PKG##*/} has no ${CHECKSUM_KEY% } annotation."
      exit 1
    fi
    expected="${recorded%%[[:space:]]#*}" # drop a trailing comment, if any
    expected="${expected//[[:space:]]/}"
    expected="${expected#sha256:}"
    if [[ "${expected}" == "${checksum}" ]]; then
      log "${ARTIFACTHUB_PKG##*/} carries the checksum of ${tarball##*/}."
      exit 0
    fi
    if [[ "${mode}" == "verify" ]]; then
      log "${ARTIFACTHUB_PKG##*/} has sha256:${expected}, but ${tarball##*/} is ${checksum}."
      log "Run scripts/checksum.sh --update after a release build."
      exit 1
    fi
    ;;
esac

if [[ "${mode}" == "update" ]]; then
  # Replace the value of the checksum key on its own line, whatever its indentation; keep every
  # other byte of the file as it is.
  in_place="${ARTIFACTHUB_PKG}.tmp"
  awk -v key="${CHECKSUM_KEY}" -v value="sha256:${checksum}" '
    {
      line = $0
      sub(/^[ \t]*/, "", line)
      if (line !~ /^#/ && index(line, key) == 1) {
        print substr($0, 1, length($0) - length(line)) key value
        next
      }
      print
    }
  ' "${ARTIFACTHUB_PKG}" >"${in_place}"
  mv "${in_place}" "${ARTIFACTHUB_PKG}"
  if [[ "$(recorded_checksum)" != "sha256:${checksum}" ]]; then
    log "could not write the checksum to ${ARTIFACTHUB_PKG##*/}."
    exit 1
  fi
  log "wrote sha256:${checksum} to ${ARTIFACTHUB_PKG##*/}."
fi
