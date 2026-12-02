#!/usr/bin/env bash
# Configure live or test Stripe billing on Firebase Functions (`hadron-browser`).
# Writes gitignored `functions/.env.hadron-browser`, stores Stripe secrets in Firebase
# Secret Manager, compiles & deploys `hadronApi`, and verifies `/api/v1/health`.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

PROJECT_ID="${FIREBASE_PROJECT_ID:-hadron-browser}"
PUBLIC_BASE_URL="${HADRON_PUBLIC_BASE_URL:-https://hadron-browser.web.app}"

read_val() {
  local var_name="$1"
  local prompt="$2"
  local secret="${3:-false}"
  local current="${!var_name:-}"
  if [ -n "$current" ]; then
    printf '%s' "$current"
    return
  fi
  if [ "$secret" = "true" ]; then
    read -r -s -p "$prompt: " val >&2
    echo >&2
  else
    read -r -p "$prompt: " val >&2
  fi
  [ -n "$val" ] || { echo "Missing required value: $var_name" >&2; exit 1; }
  printf '%s' "$val"
}

echo "==> Configuring Stripe billing for Firebase project: $PROJECT_ID"
STRIPE_SECRET_KEY="$(read_val STRIPE_SECRET_KEY 'Stripe Restricted API Key (rk_test_... or rk_live_...; sk_ also accepted)' true)"
STRIPE_WEBHOOK_SECRET="$(read_val STRIPE_WEBHOOK_SECRET 'Stripe Webhook Signing Secret (whsec_...)' true)"
STRIPE_PRICE_MONTHLY="$(read_val STRIPE_PRICE_MONTHLY 'Stripe Monthly Price ID (price_...)' false)"
STRIPE_PRICE_ANNUAL="$(read_val STRIPE_PRICE_ANNUAL 'Stripe Annual Price ID (price_...)' false)"

ENV_FILE="$ROOT/functions/.env.${PROJECT_ID}"
cat >"$ENV_FILE" <<EOF
HADRON_PUBLIC_BASE_URL=${PUBLIC_BASE_URL}
STRIPE_PRICE_MONTHLY=${STRIPE_PRICE_MONTHLY}
STRIPE_PRICE_ANNUAL=${STRIPE_PRICE_ANNUAL}
HADRON_FREE_YEAR_ENABLED=${HADRON_FREE_YEAR_ENABLED:-true}
HADRON_FREE_YEAR_DAYS=${HADRON_FREE_YEAR_DAYS:-365}
HADRON_FREE_YEAR_OFFER_ENDS_AT=${HADRON_FREE_YEAR_OFFER_ENDS_AT:-1827792000}
EOF
chmod 600 "$ENV_FILE"
echo "==> Wrote gitignored env file: $ENV_FILE"

echo "==> Updating Firebase Secret Manager secrets"
printf '%s' "$STRIPE_SECRET_KEY" | npx -y firebase-tools@latest functions:secrets:set STRIPE_SECRET_KEY --data-file=- --project "$PROJECT_ID" --non-interactive
printf '%s' "$STRIPE_WEBHOOK_SECRET" | npx -y firebase-tools@latest functions:secrets:set STRIPE_WEBHOOK_SECRET --data-file=- --project "$PROJECT_ID" --non-interactive

echo "==> Building & testing functions"
npm --prefix "$ROOT/functions" test

echo "==> Deploying hadronApi to $PROJECT_ID"
npx -y firebase-tools@latest deploy --only functions --project "$PROJECT_ID" --non-interactive

echo "==> Verifying live health endpoint"
curl -sS "${PUBLIC_BASE_URL}/api/v1/health"
echo
