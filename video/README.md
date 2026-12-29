# Vídeo do BreakDesk para Reels

45 s, 1080×1920, 30 fps. Resultado em `breakdesk-reels.mp4`.

As cenas são 3D em Three.js com GSAP (`src/scenes.js`). A cena da seta quebrando os pilares (6 a 9 s) é Blender/Cycles (`smash.py`). Música e efeitos são sintetizados em `audio.py`, sem sample de terceiros. As telas em `ui/` são capturas do app feitas por `capture.js`; a área de trabalho com a lista de impressoras é ilustrativa.

## Gerar de novo

Precisa de Node, Playwright com Chromium, ffmpeg e Python com `bpy numpy scipy soundfile`.

```bash
npm install
python smash.py 0-89 5 75
npm run render
python audio.py
./montar.sh
```

Para conferir um instante sem renderizar tudo: `node render.js still 12.5` (salva em `out/stills/`).

Para mudar um texto, edite a chamada `text(...)` da cena, renderize só ela com `node render.js scenes N` e rode `./montar.sh`.
