# The image the `backup` and `restore` services run docker/backup-images.sh
# in (docs/design/m4b-images.md, Appendix J): the postgres service's own
# pinned image, which docker-compose.server.yml passes as POSTGRES_IMAGE, so
# pg_dump and pg_restore match the server exactly, and nothing more than a
# folder and its user.
#
# Both services run as the app's user, UID 1000, since the server keeps every
# image file readable by that user alone, and root without capabilities could
# not read one. A new named volume takes the owner and mode of the folder it
# is first mounted over when that folder is in the image, so `/backups` is
# made here, the app user's and owner-only, and a new backups volume starts
# writable by the backup and by nothing else. The image runs as that user
# too, so a run that forgets the compose file's `user` is the same run.
ARG POSTGRES_IMAGE
FROM ${POSTGRES_IMAGE}
RUN install -d -o 1000 -g 1000 -m 700 /backups
USER 1000:1000
