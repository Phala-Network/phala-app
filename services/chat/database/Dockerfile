# One machine of the database, and the machine that restores its archive: README.md.
# From services/chat:
#   docker build --file database/Dockerfile --tag phala-chat-database:test .
#
# Postgres 18 with WAL-G comes from the image that the Phala Pay team builds and keeps free
# of known holes. Patroni is the release that the Postgres project packages.
FROM gcr.io/etcd-development/etcd:v3.5.37@sha256:11cb830c35e5467abc6458bbff337423a80e2672d4b1f992eaf51d9b07452af9 AS etcd

FROM ghcr.io/phala-network/postgres-walg:v0.16.0@sha256:b9f6b65eb3fb20c8d7e3ebfad56a4638292f62ca7c40a4e679fa1c5fd9927301
USER root
RUN echo 'deb [signed-by=/usr/local/share/keyrings/postgres.gpg.asc] http://apt.postgresql.org/pub/repos/apt trixie-pgdg main' >/etc/apt/sources.list.d/pgdg.list \
    && apt-get update \
    && apt-get install --yes --no-install-recommends patroni=4.1.6-2.pgdg13+1 python3-etcd curl \
    && rm -rf /var/lib/apt/lists/*
COPY --from=etcd /usr/local/bin/etcd /usr/local/bin/etcdctl /usr/local/bin/
COPY database/*.sh deploy/after-restore.sql /usr/local/share/chat-database/
RUN ln -s /usr/local/share/chat-database/*.sh /usr/local/bin/ \
    && install -d -o postgres -g postgres -m 700 /data
USER postgres
WORKDIR /data
ENTRYPOINT []
CMD ["node.sh"]
