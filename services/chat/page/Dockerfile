# The web app on machines of our own: README.md. From services/chat/page, with <site> as
# `finish-web.mjs` left it:
#
#   docker build --build-context site=<site> --build-arg LIST=https://<where the release list lies> --tag phala-chat-page:test .
FROM node:24-alpine@sha256:deb5d6677935319519001805859a80efb24b45a7e9e291f574809f3b938eba6f AS conf
ARG LIST
COPY --from=site / /site
COPY headers.mjs nginx.conf /
RUN echo "$LIST" | grep -qxE 'https://[a-z0-9.-]+(/[A-Za-z0-9._-]+)*' || { echo "LIST is no address" >&2; exit 1; }; \
    mkdir /conf && node /headers.mjs /site >/conf/headers.conf && to=${LIST#https://} && host=${to%%/*} && sed "s|LIST_HOST|$host|; s|LIST_PATH|${to#"$host"}|" /nginx.conf >/conf/nginx.conf \
    && rm /site/_headers && find /site -name '*.br' -delete && chmod -R u=rwX,go=rX /site /conf

FROM nginx:1.30.9-alpine@sha256:83cc137be6094da4a311e2882a048eb15d463ff06250f4c05dd611d27468bdce
COPY --from=conf /conf /etc/nginx
COPY --from=conf /site /site
RUN nginx -t
USER nginx
ENTRYPOINT ["nginx", "-g", "daemon off;"]
CMD []
