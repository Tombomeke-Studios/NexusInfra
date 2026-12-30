#!/bin/sh
# A broker user with only the permissions one node agent needs (docs/security.md, "What an agent needs from the
# broker"), for the integration tests. $1: how to run rabbitmqctl, e.g. "docker exec <container> rabbitmqctl".
set -eu
ctl="$1"
node='node-perm'
queue="nexusinfra\\.node-commands\\.$node"
$ctl -q add_user "$node" "$node-pass" || $ctl -q change_password "$node" "$node-pass"
$ctl -q set_permissions -p / "$node" "^$queue\$" "^($queue|finvault\\.events|finvault\\.events\\.dlx)\$" "^($queue|finvault\\.events)\$"
$ctl -q set_topic_permissions -p / "$node" finvault.events \
  "^(monitoring\\.(heartbeat|stats)\\.node\\.$node|infra\\.server\\.(started|stopped|crashed|health|image-updated|update-failed)\\.$node|infra\\.node\\.inventory\\.$node)\$" \
  "^infra\\.server\\.(start|stop|kill|restart|update)\\.$node\$"
