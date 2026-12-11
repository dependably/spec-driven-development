#!/usr/bin/env bash
# Mirror this GitLab commit to the public GitHub repository as ONE SSH-signed
# squash commit on top of GitHub's current branch head, plus (on a release tag
# pipeline) a signed annotated tag at that commit.
#
# Why a squash commit and not a plain `git push`: the GitHub repositories carry
# a "Require signed commits" ruleset on every branch, and GitLab history is not
# signed, so pushing it as-is is rejected. Every commit this script pushes is
# created here and signed with the release bot's key. Same model as
# dependably-community's build/release-to-github.sh; keep the copies in step.
#
# Usage: ci/mirror-to-github.sh <owner/repo>
#
# Required environment (GitLab CI/CD variables unless noted):
#   GITHUB_TOKEN             contents:write on the mirror (masked)
#   RELEASE_SIGNING_KEY_B64  base64 of the passphrase-less SSH signing key
#                            (protected + masked, so the ref must be protected)
#   RELEASE_BOT_EMAIL        a verified email of the GitHub account that holds
#                            the signing key
#   CI_COMMIT_SHA            set by GitLab
# Optional:
#   CI_COMMIT_TAG            set by GitLab on a tag pipeline; mirrors the tag too
#   GITHUB_MIRROR_BRANCH     branch to update on GitHub (default: main)
#   CI_DEFAULT_BRANCH        set by GitLab; a release tag must be on this branch
#
# The job must clone full history (GIT_DEPTH: 0): the drift guard below has to
# resolve GitHub's head back to a commit in this repository.
#
# Release tags: a tag is mirrored only when its commit is on the default branch
# and GitHub has not already moved past it. Run the tag's mirror job before
# mirroring any later commit of the default branch.
set -euo pipefail

EXPECTED_REPO="${1:?usage: mirror-to-github.sh <owner/repo>}"
: "${GITHUB_TOKEN:?GITHUB_TOKEN must be set (masked CI/CD variable)}"
: "${CI_COMMIT_SHA:?CI_COMMIT_SHA must be set}"
: "${RELEASE_SIGNING_KEY_B64:?RELEASE_SIGNING_KEY_B64 must be set (protected + masked CI/CD variable: base64 of the SSH signing key). Empty on an unprotected ref.}"
: "${RELEASE_BOT_EMAIL:?RELEASE_BOT_EMAIL must be set (a verified email of the GitHub account that holds the signing key)}"

BRANCH="${GITHUB_MIRROR_BRANCH:-main}"
TAG="${CI_COMMIT_TAG:-}"
SHORT_SHA="${CI_COMMIT_SHORT_SHA:-$(git rev-parse --short "$CI_COMMIT_SHA")}"

echo "Mirroring $CI_COMMIT_SHA${TAG:+ (tag $TAG)} to github.com/${EXPECTED_REPO} ${BRANCH}"

# GitHub marks a commit Verified only when the committer email is a verified
# address on the account the signing key is registered to, so the identity is a
# CI/CD variable that travels with the key rather than a literal here.
git config user.email "$RELEASE_BOT_EMAIL"
git config user.name  "Dependably Release Bot"

# SSH signing key. The variable holds the private key base64-encoded onto one
# line, the only form GitLab can mask. It is decoded into a 0600 temp file
# (ssh-keygen refuses a private key with wider permissions) that the EXIT trap
# removes. The allowed-signers file pins this one key to the bot identity; the
# pre-push verification below reads it.
SIGNING_DIR=$(mktemp -d)
MSG_FILE=$(mktemp)
# Leave nothing behind in a build directory the runner may reuse: no key, no
# bot identity, no signing configuration, no github remote.
cleanup() {
  rm -rf "$SIGNING_DIR" "$MSG_FILE"
  for key in user.email user.name gpg.format user.signingkey gpg.ssh.allowedSignersFile; do
    git config --unset "$key" 2>/dev/null || true
  done
  git remote remove github 2>/dev/null || true
}
trap cleanup EXIT
SIGNING_KEY="$SIGNING_DIR/signing_key"
ALLOWED_SIGNERS="$SIGNING_DIR/allowed_signers"
( umask 077; printf '%s' "$RELEASE_SIGNING_KEY_B64" | base64 -d > "$SIGNING_KEY" )
SIGNING_PUB=$(ssh-keygen -y -f "$SIGNING_KEY") \
  || { echo "ERROR: RELEASE_SIGNING_KEY_B64 is not a passphrase-less SSH private key" >&2; exit 1; }
printf '%s\n' "$SIGNING_PUB" > "$SIGNING_KEY.pub"
printf '%s namespaces="git" %s\n' "$RELEASE_BOT_EMAIL" "$SIGNING_PUB" > "$ALLOWED_SIGNERS"
SIGNING_FINGERPRINT=$(ssh-keygen -lf "$SIGNING_KEY.pub" | awk '{print $2}')
echo "Signing as $RELEASE_BOT_EMAIL with SSH key $SIGNING_FINGERPRINT"
git config gpg.format ssh
git config user.signingkey "$SIGNING_KEY"
git config gpg.ssh.allowedSignersFile "$ALLOWED_SIGNERS"

# Configure the GitHub remote without embedding the token in the URL (which
# would appear in process listings and in .git/config). The token travels as an
# HTTP Authorization header instead.
git remote remove github 2>/dev/null || true
git remote add github "https://github.com/${EXPECTED_REPO}.git"
AUTH_HEADER="AUTHORIZATION: basic $(printf 'oauth2:%s' "$GITHUB_TOKEN" | base64 | tr -d '\n')"

# Run a git command with the GitHub Authorization header attached. The header
# goes through GIT_CONFIG_COUNT/KEY/VALUE rather than `git -c http.extraHeader=…`
# because /proc/<pid>/cmdline is world-readable on the runner host while
# /proc/<pid>/environ is owner-only. The variables are scoped to the single
# invocation, so no stray Authorization header is sent to `origin`.
git_github() {
  GIT_CONFIG_COUNT=1 \
  GIT_CONFIG_KEY_0=http.extraHeader \
  GIT_CONFIG_VALUE_0="$AUTH_HEADER" \
  git "$@"
}

# Paranoia: confirm the remote URL still matches the expected repo slug.
ACTUAL_URL=$(git remote get-url github)
case "$ACTUAL_URL" in
  *"github.com/${EXPECTED_REPO}.git") ;;
  *) echo "ERROR: github remote does not point at ${EXPECTED_REPO}" >&2; exit 1 ;;
esac

FINAL_TREE=$(git rev-parse "${CI_COMMIT_SHA}^{tree}")

if [ -n "$TAG" ]; then
  # A re-run of an already mirrored tag succeeds without touching anything,
  # even after the branch has moved on. A tag that exists with other content
  # is never moved.
  TAG_LINES=$(git_github ls-remote github "refs/tags/${TAG}") \
    || { echo "ERROR: cannot read github.com/${EXPECTED_REPO} (check GITHUB_TOKEN)" >&2; exit 1; }
  if [ -n "$TAG_LINES" ]; then
    git_github fetch --no-tags --quiet github "refs/tags/${TAG}"
    if [ "$(git rev-parse 'FETCH_HEAD^{tree}')" = "$FINAL_TREE" ]; then
      echo "Tag $TAG is already on GitHub with this content; nothing to do"
      exit 0
    fi
    echo "ERROR: tag $TAG already exists on GitHub with different content. Tags are never moved." >&2
    exit 1
  fi

  # The branch update below publishes the tagged commit's tree as the mirror
  # branch, so the tag has to be on the default branch. A tag pipeline carries
  # no branch, hence the explicit fetch.
  SOURCE_BRANCH="${CI_DEFAULT_BRANCH:-$BRANCH}"
  git fetch --no-tags --quiet origin "+refs/heads/${SOURCE_BRANCH}:refs/remotes/origin/${SOURCE_BRANCH}" \
    || { echo "ERROR: cannot fetch ${SOURCE_BRANCH} from origin to check where tag $TAG sits" >&2; exit 1; }
  git merge-base --is-ancestor "$CI_COMMIT_SHA" "refs/remotes/origin/${SOURCE_BRANCH}" \
    || { echo "ERROR: tag $TAG ($CI_COMMIT_SHA) is not on ${SOURCE_BRANCH}. Only releases cut from ${SOURCE_BRANCH} are mirrored." >&2; exit 1; }
fi

# Resolve GitHub's current branch head. ls-remote separates "the branch does
# not exist yet" (exit 0, no output) from an auth or network failure (non-zero),
# which must stop the job rather than be mistaken for an empty repository.
REMOTE_LINE=$(git_github ls-remote github "refs/heads/${BRANCH}") \
  || { echo "ERROR: cannot read github.com/${EXPECTED_REPO} (check GITHUB_TOKEN)" >&2; exit 1; }
GH_HEAD=""
if [ -n "$REMOTE_LINE" ]; then
  git_github fetch --no-tags --quiet github "refs/heads/${BRANCH}"
  GH_HEAD=$(git rev-parse FETCH_HEAD)
  echo "GitHub ${BRANCH} HEAD: $GH_HEAD"
else
  echo "GitHub ${BRANCH} does not exist yet (first mirror into an empty repository)"
fi

# Drift guard. GitHub's head must be something this pipeline (or the unsigned
# mirror that preceded it) published: either a squash commit carrying a
# GitLab-Source trailer, or a commit that exists verbatim in this repository.
# The trailer is believed only on a commit signed with the bot's key: anyone
# can copy a trailer into a commit made on GitHub (an amend, a cherry-pick, a
# pasted message), and trusting it would let the tree replacement below erase
# that commit's changes.
# That source commit must also be an ancestor of (or equal to) the commit being
# mirrored. Anything else means GitHub received a change GitLab does not have,
# or an older pipeline is being re-run over a newer mirror; both stop here
# rather than being silently overwritten by the tree replacement below.
if [ -n "$GH_HEAD" ]; then
  BASELINE_SHA=$(git show -s --format='%(trailers:key=GitLab-Source,valueonly,separator=)' "$GH_HEAD" | tr -d '[:space:]')
  if [ -n "$BASELINE_SHA" ]; then
    printf '%s' "$BASELINE_SHA" | grep -Eqx '[0-9a-f]{40}' \
      || { echo "ERROR: GitHub ${BRANCH} head $GH_HEAD has a GitLab-Source trailer that is not a full commit id. Reconcile GitHub with GitLab before mirroring." >&2; exit 1; }
    git verify-commit "$GH_HEAD" >/dev/null 2>&1 \
      || { echo "ERROR: GitHub ${BRANCH} head $GH_HEAD has a GitLab-Source trailer but is not signed with the release bot key ($SIGNING_FINGERPRINT). Either a commit was made on GitHub directly, or the signing key was rotated since the last mirror. Reconcile GitHub with GitLab before mirroring." >&2; exit 1; }
    echo "Baseline from GitHub HEAD trailer: $BASELINE_SHA"
  else
    BASELINE_SHA="$GH_HEAD"
    echo "GitHub HEAD has no GitLab-Source trailer; treating it as a verbatim GitLab commit"
  fi
  git cat-file -e "${BASELINE_SHA}^{commit}" 2>/dev/null \
    || { echo "ERROR: GitHub ${BRANCH} is at a commit this repository does not know ($BASELINE_SHA). Reconcile GitHub with GitLab before mirroring." >&2; exit 1; }
  git merge-base --is-ancestor "$BASELINE_SHA" "$CI_COMMIT_SHA" \
    || { echo "ERROR: GitHub ${BRANCH} was mirrored from $BASELINE_SHA, which is not an ancestor of $CI_COMMIT_SHA. Refusing to move the mirror backwards or sideways.${TAG:+ GitHub is already past tag $TAG: its mirror job has to run before any later commit is mirrored.}" >&2; exit 1; }
fi

TARGET_SHA=""
PUSH_REFS=()

if [ -n "$GH_HEAD" ] && [ "$(git rev-parse "${GH_HEAD}^{tree}")" = "$FINAL_TREE" ]; then
  # Same content already published: no empty commit.
  TARGET_SHA="$GH_HEAD"
  echo "GitHub ${BRANCH} already has this tree; no new commit"
else
  {
    if [ -n "$TAG" ]; then
      printf 'chore(release): %s\n\n' "${TAG#v}"
    else
      printf 'chore(mirror): sync to %s\n\n' "$SHORT_SHA"
    fi
    printf 'GitLab-Source: %s\n' "$CI_COMMIT_SHA"
  } > "$MSG_FILE"
  if [ -n "$GH_HEAD" ]; then
    TARGET_SHA=$(git commit-tree -S "$FINAL_TREE" -p "$GH_HEAD" -F "$MSG_FILE")
  else
    TARGET_SHA=$(git commit-tree -S "$FINAL_TREE" -F "$MSG_FILE")
  fi
  echo "Squash commit: $TARGET_SHA"
  # Defence-in-depth: the squash tree must equal the mirrored commit's tree.
  [ "$(git rev-parse "${TARGET_SHA}^{tree}")" = "$FINAL_TREE" ] \
    || { echo "ERROR: squash tree differs from the tree of $CI_COMMIT_SHA" >&2; exit 1; }
  # Nothing unsigned leaves the runner. A signing step that silently produced
  # no signature (wrong key format, missing ssh-keygen) stops here.
  git verify-commit "$TARGET_SHA" \
    || { echo "ERROR: squash commit $TARGET_SHA carries no valid signature" >&2; exit 1; }
  PUSH_REFS+=("${TARGET_SHA}:refs/heads/${BRANCH}")
fi

if [ -n "$TAG" ]; then
  # Signed annotated tag at the squash commit (the tag is known not to exist on
  # GitHub yet). -f repoints the local tag the runner checked out (it names the
  # GitLab commit) inside this clone only; origin is never pushed to.
  git tag -sf "$TAG" "$TARGET_SHA" -m "$TAG"
  git verify-tag "$TAG" \
    || { echo "ERROR: tag $TAG carries no valid signature" >&2; exit 1; }
  PUSH_REFS+=("refs/tags/${TAG}")
fi

if [ "${#PUSH_REFS[@]}" -eq 0 ]; then
  echo "Nothing to push: GitHub is already in sync"
else
  # Atomic: the branch and the tag land together or not at all. No --force;
  # GitHub is downstream and the squash commit is a fast-forward of its head.
  git_github push --atomic github "${PUSH_REFS[@]}"
fi

# Post-push verification: catches a silent partial push or auth failure.
REMOTE_NOW=$(git_github ls-remote github "refs/heads/${BRANCH}" | awk '{print $1}')
[ "$REMOTE_NOW" = "$TARGET_SHA" ] \
  || { echo "ERROR: post-push: GitHub ${BRANCH} is at ${REMOTE_NOW:-<missing>}, expected $TARGET_SHA" >&2; exit 1; }
if [ -n "$TAG" ]; then
  git_github ls-remote --exit-code github "refs/tags/${TAG}" >/dev/null \
    || { echo "ERROR: post-push: tag ${TAG} not visible on GitHub" >&2; exit 1; }
fi

echo "Mirror complete: $CI_COMMIT_SHA -> github.com/${EXPECTED_REPO} ${BRANCH} ($TARGET_SHA)"
