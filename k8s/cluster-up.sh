#!/usr/bin/env bash
# Bootstrap the local kind cluster for GitOps. Installs the platform layer
# (ingress, metrics-server, Argo CD) and the out-of-band secret, then hands
# control to Argo CD, which deploys chatty from this same repo's
# charts/chatty chart. This script does NOT build or deploy the app
# image — that's a separate release step (see .github/workflows, once it
# exists).
#
# Idempotent; rerun freely. After `kind delete cluster --name chatty`,
# this recreates everything except the database contents.
set -euo pipefail

cd "$(dirname "$0")/.."

CLUSTER=chatty
CTX="kind-$CLUSTER"
INGRESS_NGINX_MANIFEST=https://raw.githubusercontent.com/kubernetes/ingress-nginx/main/deploy/static/provider/kind/deploy.yaml
METRICS_SERVER_MANIFEST=https://github.com/kubernetes-sigs/metrics-server/releases/latest/download/components.yaml
ARGOCD_MANIFEST=https://raw.githubusercontent.com/argoproj/argo-cd/stable/manifests/install.yaml
# Applied from the local checkout, not a remote raw URL: unlike the
# frameworks/charts split, this repo carries its own Application manifest.
# The -kind variant layers charts/chatty/values-kind.yaml over values.yaml so
# the localtest.me host and plain-http cookie stay out of the production
# values Argo CD syncs to Hetzner.
APPLICATION_MANIFEST=argocd/chatty-kind.yaml

if [[ ! -f .env ]]; then
  echo "ERROR: .env not found at repo root. Create it with SESSION_SECRET," >&2
  echo "GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET and OPENROUTER_API_KEY (values" >&2
  echo "unquoted) -- these four map straight onto the chatty-auth" >&2
  echo "Secret. Non-secret app config (APP_ORIGIN, ALLOWED_EMAILS, etc.)" >&2
  echo "belongs in charts/chatty/values.yaml, not here." >&2
  exit 1
fi

# 1. Cluster (host ports 80/443 -> ingress)
if ! kind get clusters 2>/dev/null | grep -qx "$CLUSTER"; then
  kind create cluster --config k8s/kind-config.yaml
fi

# 2. Ingress controller
kubectl --context "$CTX" get deploy -n ingress-nginx ingress-nginx-controller >/dev/null 2>&1 || \
  kubectl --context "$CTX" apply -f "$INGRESS_NGINX_MANIFEST"
kubectl --context "$CTX" wait -n ingress-nginx --for=condition=ready pod \
  --selector=app.kubernetes.io/component=controller --timeout=180s

# 3. metrics-server (kind kubelets use self-signed certs)
kubectl --context "$CTX" get deploy -n kube-system metrics-server >/dev/null 2>&1 || {
  kubectl --context "$CTX" apply -f "$METRICS_SERVER_MANIFEST"
  kubectl --context "$CTX" -n kube-system patch deploy metrics-server --type=json \
    -p '[{"op":"add","path":"/spec/template/spec/containers/0/args/-","value":"--kubelet-insecure-tls"}]'
}

# 4. App namespace + the one secret that never enters git
kubectl --context "$CTX" create namespace chatty --dry-run=client -o yaml \
  | kubectl --context "$CTX" apply -f -
# Only the keys the app actually reads from the Secret. The dev .env also
# carries DATABASE_URL, APP_ORIGIN and friends; those are chart values in the
# cluster (and `env:` beats `envFrom:` in the pod spec, so they would be dead
# weight at best), and a dev DATABASE_URL sitting in a cluster Secret is a
# misleading thing to leave lying around. BRAVE_SEARCH_API_KEY is optional:
# only needed when app.searchProvider=brave with web search on.
SECRET_KEYS=(OPENROUTER_API_KEY GOOGLE_CLIENT_ID GOOGLE_CLIENT_SECRET GOOGLE_TOKEN_ENCRYPTION_KEY SESSION_SECRET BRAVE_SEARCH_API_KEY)
# Temporary OpenCode -> OpenRouter rollback key; see docs/deployment.md for
# its explicit removal after the rollback window. Do not retain arbitrary keys.
RETAINED_SECRET_KEYS=(OPENCODE_API_KEY)
SECRET_ARGS=()
for key in "${SECRET_KEYS[@]}"; do
  value=$(grep -E "^${key}=" .env | tail -n1 | cut -d= -f2-) || true
  if [[ -n "${value}" ]]; then
    SECRET_ARGS+=(--from-literal="${key}=${value}")
  elif [[ "${key}" != "BRAVE_SEARCH_API_KEY" ]]; then
    echo "ERROR: ${key} missing or empty in .env" >&2
    exit 1
  fi
done
# Use an explicitly supplied rollback value when present; otherwise carry the
# existing value forward without displaying it. Omitting the key from .env is
# not removal: use the documented patch + current-only apply after migration.
for key in "${RETAINED_SECRET_KEYS[@]}"; do
  value=$(grep -E "^${key}=" .env | tail -n1 | cut -d= -f2- || true)
  if [[ -z "${value}" ]]; then
    read_error_file=$(mktemp)
    trap 'rm -f "$read_error_file"' EXIT
    if encoded=$(kubectl --context "$CTX" -n chatty get secret chatty-auth \
      -o jsonpath="{.data.${key}}" 2>"$read_error_file"); then
      if [[ -n "${encoded}" ]]; then
        if ! value=$(printf '%s' "${encoded}" | base64 -d 2>/dev/null); then
          echo "ERROR: could not decode existing ${key} in chatty-auth; aborting before Secret apply" >&2
          exit 1
        fi
      else
        value=""
      fi
    elif grep -Eiq "Error from server \\(NotFound\\)|jsonpath.*not[ -]found|secrets?.*not[ -]found|${key}.*not[ -]found|the server could not find the requested resource|^NotFound$|^not[ -]found$" "$read_error_file"; then
      value=""
    else
      echo "ERROR: could not read existing ${key} from chatty-auth; aborting before Secret apply" >&2
      exit 1
    fi
    rm -f "$read_error_file"
    trap - EXIT
  fi
  if [[ -n "${value}" ]]; then
    SECRET_ARGS+=(--from-literal="${key}=${value}")
  fi
done
kubectl --context "$CTX" -n chatty create secret generic chatty-auth \
  "${SECRET_ARGS[@]}" --dry-run=client -o yaml \
  | kubectl --context "$CTX" apply -f -

# 5. Argo CD (UI at http://argocd.localtest.me, user admin)
if ! kubectl --context "$CTX" get ns argocd >/dev/null 2>&1; then
  kubectl --context "$CTX" create namespace argocd
  kubectl --context "$CTX" apply --server-side -n argocd -f "$ARGOCD_MANIFEST"
  # Plain http behind the nginx ingress
  kubectl --context "$CTX" -n argocd patch configmap argocd-cmd-params-cm \
    --type merge -p '{"data":{"server.insecure":"true"}}'
  kubectl --context "$CTX" -n argocd rollout restart deploy argocd-server
  cat <<'EOF' | kubectl --context "$CTX" apply -f -
apiVersion: networking.k8s.io/v1
kind: Ingress
metadata:
  name: argocd
  namespace: argocd
spec:
  ingressClassName: nginx
  rules:
    - host: argocd.localtest.me
      http:
        paths:
          - path: /
            pathType: Prefix
            backend:
              service:
                name: argocd-server
                port:
                  number: 80
EOF
fi
kubectl --context "$CTX" -n argocd rollout status deploy/argocd-server --timeout=300s

# 6. The Application: from here on, Argo CD owns app deployment
kubectl --context "$CTX" apply -f "$APPLICATION_MANIFEST"

echo
echo "Bootstrap done. Argo CD will sync chatty from this repo."
echo "  app:     http://localhost/                    (Google SSO)"
echo "  argocd:  http://argocd.localtest.me/          (admin; password below)"
kubectl --context "$CTX" -n argocd get secret argocd-initial-admin-secret \
  -o jsonpath='{.data.password}' 2>/dev/null | base64 -d && echo
