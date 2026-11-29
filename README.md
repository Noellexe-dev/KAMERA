# KAMERA (PWA)

Cámara computational instalable: se abre como página, pide permiso de cámara al iniciar, mantiene un buffer de fotogramas previos y al pulsar el obturador combina varias tomas con fusión de exposición en WebGL2 para reducir contrastes extremos.

## Estado actual

- Preview full-screen con tema oscuro y acento dorado.
- Buffer circular de los últimos fotogramas (“disparo desde que se abre”).
- Ráfaga de 3 o 5 tomas según capacidades del dispositivo.
- Fusión HDR por ganancias + tone mapping ACES en WebGL2.
- Modos `AUTO`, `HDR` y `NOCHE`.
- Galería local en IndexedDB, descarga y compartir.
- Instalable desde Chrome Android (icono en pantalla de inicio) mediante `manifest.webmanifest` + service worker.
- Deploy automático a GitHub Pages con GitHub Actions.

## Publicar en GitHub Pages (recomendado)

1. Crea un repositorio **público** en GitHub desde la web. Si te ofrece crear README/licencia, omítelo para evitar conflictos.
2. En esta carpeta, conecta tu repo y sube el código:

```bash
git remote add origin https://github.com/TU-USUARIO/TU-REPO.git
git branch -M main
git push -u origin main
```

3. En GitHub entra a **Settings → Pages → Build and deployment → Source: GitHub Actions**. El workflow `.github/workflows/deploy.yml` ya está listo: al hacer push se publica solo.
4. Tu enlace será:

```
https://TU-USUARIO.github.io/TU-REPO/
```

Ábrelo en **Chrome Android** → menú ⋮ → **Instalar app** / **Añadir a pantalla de inicio**. Ya tienes KAMERA anclada sin APK.

GitHub Pages sirve por HTTPS, así que la cámara funcionará directamente en el teléfono.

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
