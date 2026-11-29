# KAMERA (PWA)

Cámara computational instalable: se abre como página, pide permiso de cámara al iniciar y al pulsar el obturador captura una ráfaga corta directamente del vídeo en pantalla. Alinea y fusiona las tomas en WebGL2 para reducir contrastes extremos, y guarda el resultado en segundo plano sin trabar la cámara.

**URL pública:** https://noellexe-dev.github.io/KAMERA/

## Estado actual

- Preview full-screen con tema oscuro y acento dorado.
- Ráfaga de 3 o 5 tomas según capacidades del dispositivo.
- Captura desde el elemento `<video>`: la foto sale con la **misma orientación y encuadre** que la vista previa (sin fotos giradas ni EXIF duplicado).
- Fusión HDR por ganancias en espacio lineal + tone mapping ACES sobre la **luminancia** + conversión sRGB final en WebGL2 (preserva el matiz, sin azules/morados artificiales).
- Balance de blancos suave estimado en tonos medios y saturación con protección de piel (color natural y limpio estilo Pixel).
- Alineado por traslación de los fotogramas antes de fusionar (menos fantasmas).
- Modo `CINE`: rango amplio, curva con toe/hombro y microcontraste, split toning frío-cálido muy sutil, atmósfera suave y piel respetada.
- Procesado en cola en segundo plano: el obturador queda libre apenas se dispara; hasta 3 fotos esperando, con indicador de cola.
- **Bandeja de fotos**: cada disparo se registra al instante en IndexedDB con vista previa (`PROCESANDO`); al terminar se sustituye por la imagen final. Se abre con el botón de galería.
- Desde la bandeja se abre cada foto y se decide: **Descargar**, **Compartir** o **Descartar**. Descartar una foto en procesamiento evita que reaparezca.
- Pipeline optimizado para Galaxy A14: lienzos y texturas WebGL reutilizados, sin `ImageBitmap`, alineado en 56px, codificación JPEG 0.90 y miniaturas que leen solo la foto nueva.
- Modos `AUTO`, `HDR`, `NOCHE` y `CINE`.
- Galería local en IndexedDB, descarga y compartir.
- Instalable desde Chrome Android (icono en pantalla de inicio) mediante `manifest.webmanifest` + service worker.
- Deploy automático a GitHub Pages con GitHub Actions.

## Publicar / actualizar

El remote ya apunta a `Noellexe-dev/KAMERA`. Para publicar cambios:

```bash
cd kamera-web
git add -A
git commit -m "tu cambio"
git push origin main
```

El workflow `.github/workflows/deploy.yml` publica automáticamente en https://noellexe-dev.github.io/KAMERA/.

Si es la primera vez en esta máquina y Git pide credenciales, usa un **Personal Access Token** de GitHub como contraseña (o configura GitHub CLI / SSH).

Para instalar: abre la URL en **Chrome Android** → menú ⋮ → **Instalar app** / **Añadir a pantalla de inicio**. Ya tienes KAMERA anclada sin APK. GitHub Pages sirve por HTTPS, así que la cámara funciona directamente en el teléfono.

## Prueba local

En escritorio (cámara permitida en `localhost`):

```bash
python3 -m http.server 8080
# abre http://localhost:8080
```

Si cambias los iconos, regenéralos con `npm run icons`.

## Límites honestos

El navegador no expone control real del sensor (exposición por toma, RAW, AE lock). KAMERA simula el bracket ganando/recortando digitalmente cada fotograma antes de fusionar:

- **Sí mejora**: sombras de la persona, luces del fondo, ruido por promediado, tone mapping natural.
- **No puede recuperar**: detalle que el sensor ya quemó en la captura original.

El proyecto nativo `../kam-camera` (Camera2) se conserva como referencia para una versión con HDR+ real.

## Pruebas recomendadas

- Persona delante de una ventana muy iluminada.
- Interior oscuro con exterior brillante al fondo.
- Escena nocturna con luces y rostro iluminado.
- Sujeto en movimiento para detectar fantasmas en la fusión.

Compara siempre contra la cámara de stock del mismo teléfono.
