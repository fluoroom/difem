# syntax=docker/dockerfile:1
FROM nginx:1.29-alpine

# The page is a single self-contained file; serve it for both / and /difem.html.
# Drop the image's default vhost so this server block is the default one.
RUN rm -f /etc/nginx/conf.d/default.conf
COPY deploy/nginx.conf /etc/nginx/conf.d/difem.conf
COPY dist/difem.html /usr/share/nginx/html/difem.html

EXPOSE 80

HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
  CMD wget -q -O /dev/null http://127.0.0.1/healthz || exit 1
