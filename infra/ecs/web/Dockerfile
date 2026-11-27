FROM nginx:alpine@sha256:892bb2152464f0c5d8972593a5f5afaf8054552580b699d95f8ff4af08c2d33d

ENV FIRELANE_ALB_HOST="" NGINX_ENVSUBST_FILTER=^FIRELANE_
COPY rootfs/ /
COPY default.conf.template /etc/nginx/templates/default.conf.template
EXPOSE 80
