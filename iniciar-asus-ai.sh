#!/bin/bash
cd ~/ASUS-Local-AI/server && node index.js &
SERVER_PID=$!
sleep 2
cd ~/ASUS-Local-AI/client && npm run dev &
CLIENT_PID=$!
sleep 2
xdg-open http://localhost:5173
wait $SERVER_PID $CLIENT_PID
