# KAMERA (PWA)

Cámara computational instalable: se abre como página, pide permiso de cámara al iniciar, mantiene un buffer de fotogramas previos y al pulsar el obturador combina varias tomas con fusión de exposición en WebGL2 para reducir contrastes extremos.

**URL pública:** https://noellexe-dev.github.io/KAMERA/

## Estado actual

- Preview full-screen con tema oscuro y acento dorado.
- Buffer circular de los últimos fotogramas (“disparo desde que se abre”).
- Ráfaga de 3 o 5 tomas según capacidades del dispositivo.
- Fusión HDR por ganancias en espacio lineal + tone mapping ACES + conversión sRGB final en WebGL2.
- Alineado por traslación de los fotogramas antes de fusionar (menos fantasmas).
- La fusión usa solo tomas completas del sensor; el buffer previo queda para vista previa inmediata.
- Orientación EXIF aplicada explícitamente (corrige fotos giradas en Samsung Galaxy A14).
- Punto negro, contraste suave y nitidez equilibrada para eliminar el velo blanco y recuperar detalle.
- Modos `AUTO`, `HDR` y `NOCHE`.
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
