#!/bin/bash
# Junta as cenas (out/seg) com a trilha (out/trilha-bruta.wav) no MP4 final do Reels.
set -euo pipefail
cd "$(dirname "$0")"
for i in $(seq -w 0 10); do echo "file 'seg/$i.mp4'"; done > out/lista.txt
ffmpeg -y -v error -i out/trilha-bruta.wav -af loudnorm=I=-14:TP=-1.2:LRA=9,aresample=48000 out/trilha.wav
ffmpeg -y -v error -f concat -safe 0 -i out/lista.txt -i out/trilha.wav \
  -vf "noise=alls=3:allf=t,scale=out_color_matrix=bt709:out_range=tv,format=yuv420p" \
  -c:v libx264 -preset slow -crf 17 -maxrate 14M -bufsize 28M -profile:v high -g 60 \
  -colorspace bt709 -color_primaries bt709 -color_trc bt709 -color_range tv \
  -c:a aac -b:a 256k -t 45 -movflags +faststart breakdesk-reels.mp4
