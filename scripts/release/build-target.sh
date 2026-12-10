# decides where a build script writes and which version it stamps
# sourced, not run, so it can hand three values back to the caller

# sets BUILD_VERSION, NAME_SUFFIX and OUT_DIR from root, version, component
resolve_build_target() {
  branch=${BUILD_BRANCH_OVERRIDE-$(git -C "$1" branch --show-current 2>/dev/null || true)}
  # release case: only master builds into local-only/release
  if [ "$branch" = "master" ]; then
    BUILD_VERSION=$2
    NAME_SUFFIX=""
    OUT_DIR="$1/local-only/release/$3"
  # test build case: any other branch or a detached head
  else
    # the stamp must stay a parseable version either way
    case "$2" in
      *-*) BUILD_VERSION="$2.dev" ;;
      *) BUILD_VERSION="$2-dev" ;;
    esac
    NAME_SUFFIX="-$(printf '%s' "${branch:-detached}" | tr '/' '-')-dev"
    OUT_DIR="$1/local-only/release-archive/dev/$2"
  fi
}
