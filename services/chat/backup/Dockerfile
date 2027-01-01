# Makes the second copy of the database, and restores it: README.md. From services/chat:
#   docker build -f backup/Dockerfile -t phala-chat-backup:test .
FROM postgres:18-alpine@sha256:8b91ad9fee480dd9c050dd82285299bd6922db2a7cf19afb00fdb936ec561ce5
RUN apk add --no-cache age bash curl jq rclone
COPY backup/backup.sh backup/restore.sh backup/fingerprint.sql deploy/after-restore.sql /usr/local/share/chat-backup/
RUN ln -s /usr/local/share/chat-backup/*.sh /usr/local/bin/
USER postgres
WORKDIR /tmp
ENTRYPOINT []
CMD ["backup.sh", "--every-hour"]
