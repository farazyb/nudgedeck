# A Linux computer with nothing of NudgeDeck's on it: systemd, the oldest Node the package
# accepts, and the two coding tools setup connects.
FROM node:22.13.0-bookworm-slim AS node

FROM ubuntu:24.04
RUN apt-get update && apt-get install -y --no-install-recommends \
  systemd systemd-sysv dbus dbus-user-session ca-certificates curl \
  libnss3 libnspr4 libatk1.0-0t64 libatk-bridge2.0-0t64 libcups2t64 libdrm2 libxkbcommon0 \
  libxcomposite1 libxdamage1 libxfixes3 libxrandr2 libgbm1 libpango-1.0-0 libcairo2 libasound2t64
COPY --from=node /usr/local/ /usr/local/
RUN npm install -g @anthropic-ai/claude-code@2.1.358 @openai/codex@0.180.0
# An ordinary account with its own npm folder, so nothing needs sudo. Its session starts at every
# boot, as a desktop account's does when its person signs in.
RUN (userdel -r ubuntu || true) && useradd -m -u 1000 -s /bin/bash sam \
  && ln -s /usr/lib/systemd/system/user@.service /etc/systemd/system/multi-user.target.wants/user@1000.service \
  && su sam -c 'npm config set prefix /home/sam/.npm-global'
ENV PATH=/home/sam/.npm-global/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
CMD ["/sbin/init"]
