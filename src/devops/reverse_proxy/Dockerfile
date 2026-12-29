# nginx Stable only (even minor versions); `images.test.ts` enforces this, and
# .github/dependabot.yml ignores the odd (Mainline) minors.
FROM nginx:1.30.9-alpine-slim@sha256:2192246648c6f5e77d39051cc572201eca0eb006a4bad0347eeab4768415b682
COPY ./nginx.conf /nginx.template.conf
CMD envsubst '$PROD_HOST_NAMES,$DEV_HOST_NAMES,$HTTP_PORT' < /nginx.template.conf > /nginx.conf \
    && if [ -n "${HTTP_ONLY_PORT:-}" ]; then \
         if [ -s /run/secrets/ssl_cert ] || [ -s /run/secrets/ssl_private_key ]; then \
           echo "WARN: HTTP_ONLY_PORT is set; ignoring SSL_CERT / SSL_PRIVATE_KEY." >&2; \
         fi; \
         sed -i -E -e '/ssl_certificate/d' -e 's/(listen[[:space:]]+443)[[:space:]]+ssl;/\1;/' /nginx.conf; \
         if grep -qE '(^|[[:space:]])ssl(_|;)' /nginx.conf; then \
           echo "ERROR: SSL directives remained in /nginx.conf under HTTP_ONLY_PORT." >&2; \
           exit 1; \
         fi; \
       else \
         if [ ! -s /run/secrets/ssl_cert ] || [ ! -s /run/secrets/ssl_private_key ]; then \
           echo "ERROR: SSL_CERT / SSL_PRIVATE_KEY are missing or empty; set them in .env or set HTTP_ONLY_PORT." >&2; \
           exit 1; \
         fi; \
       fi \
    && exec nginx -c /nginx.conf -p /home
