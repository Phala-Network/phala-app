# A machine of the database, and the one that restores its archive: README.md.
# From services/chat:
#   docker build --file database/Dockerfile --tag phala-chat-database:test .
#
# Postgres 18 with WAL-G, and the wrappers around it, are those of the Phala Pay team. Its
# package source is a snapshot, so curl is the same each time.
FROM ghcr.io/phala-network/postgres-walg:v0.16.0@sha256:b9f6b65eb3fb20c8d7e3ebfad56a4638292f62ca7c40a4e679fa1c5fd9927301
RUN apt-get update && apt-get install --yes --no-install-recommends curl \
    && rm -rf /var/lib/apt/lists/* /var/log/apt /var/log/dpkg.log \
    && install -d -o postgres -g postgres -m 700 /data
COPY database/*.sh database/*.sql deploy/after-restore.sql /usr/local/share/chat-database/
# What a restored database is held against.
COPY migrations /usr/local/share/chat-database/migrations
RUN ln -s /usr/local/share/chat-database/*.sh /usr/local/bin/
USER postgres
WORKDIR /data
ENTRYPOINT []
CMD ["node.sh", "run"]
