#!/bin/sh
# Pull-the-plug demo on the local fixture: start a short night, kill -9 it in the middle of a step, start it again.
set -u
rm -rf .try
echo "$ npm run try   # a short night on examples/bomb-repo"
# its own process group, so the kill below takes npm, node and the suite run it is waiting on, all at once
setsid npm run --silent try &
PID=$!
# wait until the crew is inside a step (the traveller has started running suites)
i=0; while [ $i -lt 120 ]; do grep -q "running the suite at" .try/runs/night-*.log 2>/dev/null && break; sleep 0.5; i=$((i+1)); done
sleep 1
echo ""
echo "$ kill -9 $PID   # pull the plug"
kill -9 -$PID 2>/dev/null
sleep 2
echo ""
echo "$ npm run try   # start it again"
npm run --silent try
