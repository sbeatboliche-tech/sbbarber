# Facturación automática en ARCA (ventas de MercadoLibre)

> **Estado (2026-11-28):** activa en producción desde el 29/11/2026. Punto de venta **3** (Web Services; el 2 es el
> de los cortes a mano). Certificado alias `sbbarber`, vence el 27/11/2028: clave y certificado en
> `C:\Users\abalo\arca-sbbarber` (fuera del repo y de OneDrive). Todas las variables de abajo cargadas en Vercel.

Cada venta pagada en ML → **Factura C** a tu CUIT (monotributo) por el total de los productos (sin el envío),
al comprador (con su DNI/CUIT si lo cargó en ML; si no, Consumidor Final). El PDF se sube solo a la venta de ML.
Si la venta se cancela → **Nota de Crédito C**. Todo queda en recepcionista → ⋮ → **Facturas ARCA**.

Código: `tienda/lib/arca.js` (ARCA), `tienda/lib/facturaPdf.js` (PDF + orquestación), `tienda/api/ml-webhook.js`
(dispara), `tienda/api/ml.js` (`facturas`, `factura-pdf`, `facturar`), `assets/facturas.js` (panel).

> Si hoy usás el facturador de MercadoLibre (o de otro sistema) para estas ventas, apagalo antes de activar esto:
> si no, cada venta queda facturada dos veces.

## 1. Clave privada y pedido de certificado (en la compu)

En Git Bash, en una carpeta **fuera del repo** (ej. `Documentos/arca`). Cambiá el CUIT y el nombre:

```bash
openssl genrsa -out sbbarber.key 2048
MSYS_NO_PATHCONV=1 openssl req -new -key sbbarber.key -subj "/C=AR/O=TU NOMBRE/CN=sbbarber/serialNumber=CUIT 20XXXXXXXXX" -out sbbarber.csr
```

(`MSYS_NO_PATHCONV=1` hace falta en Git Bash de Windows: si no, toma el `-subj` como una ruta y falla.)

`sbbarber.key` es la clave privada: no se comparte, no se sube al repo, no se manda por WhatsApp.

## 2. Certificado en ARCA (con tu clave fiscal, nivel 3)

1. **Adherir el servicio**: Administrador de Relaciones de Clave Fiscal → Adherir servicio → ARCA →
   Servicios Interactivos → **Administración de Certificados Digitales**.
2. Entrar a **Administración de Certificados Digitales** → Agregar alias → alias `sbbarber` → subir `sbbarber.csr`
   → Agregar alias. Después, en el alias, **descargar el certificado** (`.crt`).
3. **Autorizar el web service**: Administrador de Relaciones de Clave Fiscal → Nueva relación → Buscar →
   ARCA → WebServices → **Facturación Electrónica** → en Representante, Buscar → elegir el computador
   fiscal `sbbarber` → Confirmar.

## 3. Punto de venta para web services

Administración de puntos de venta y domicilios → A/B/M de Puntos de venta → Agregar: un número nuevo
(ej. `3`), sistema **"Factura Electrónica - Monotributo - Web Services"**, domicilio del local.
Tiene que ser un punto de venta **solo para esto** (no el que usás a mano para los cortes).

## 4. Variables en Vercel (proyecto de la tienda → Settings → Environment Variables)

| Variable | Valor |
|---|---|
| `ARCA_CUIT` | tu CUIT, solo números |
| `ARCA_CERT` | el contenido completo del `.crt` (desde `-----BEGIN CERTIFICATE-----`) |
| `ARCA_KEY` | el contenido completo de `sbbarber.key` (desde `-----BEGIN PRIVATE KEY-----` o `RSA PRIVATE KEY`) |
| `ARCA_PTO_VTA` | el punto de venta del paso 3 (ej. `3`) |
| `ARCA_DESDE` | fecha desde la que factura solo, `AAAA-MM-DD` (ej. el día que lo activás) |
| `ARCA_PRODUCCION` | `1` |
| `ARCA_RAZON_SOCIAL` | tu nombre como figura en ARCA |
| `ARCA_DOMICILIO` | domicilio fiscal |
| `ARCA_INICIO_ACTIVIDADES` | `dd/mm/aaaa` (está en tu constancia de inscripción) |
| `ARCA_IIBB` | opcional: número de Ingresos Brutos (si no, se muestra el CUIT) |

Después: Deployments → Redeploy (las variables nuevas se toman en el próximo deploy).

## 5. Probar

En recepcionista → ⋮ → Facturas ARCA: tiene que decir "ARCA real · desde …". Poné el número de una venta
reciente de ML y tocá **Facturar**: aparece con su número de factura y el botón PDF. Las ventas nuevas se
facturan solas.

### Pruebas sin validez (opcional)

Con `ARCA_PRODUCCION` vacío usa la homologación de ARCA: hace falta otro certificado, que se pide en el servicio
**WSASS - Autogestión Certificados Homologación** (mismo `.csr`) y autorizarlo a `wsfe` ahí mismo. Esas facturas
no valen, el PDF dice "SIN VALIDEZ FISCAL" y no se suben a ML.

## Cosas a saber

- **Tope del monotributo**: el panel suma lo facturado por mes (solo estas facturas automáticas). El tope de la
  categoría K está fijo en `assets/facturas.js` (`TOPE_MONOTRIBUTO`) y ARCA lo actualiza cada semestre.
- **Errores**: si ARCA rechaza o no responde, la factura queda en "Error" con el motivo; se reintenta sola con
  la próxima notificación de esa venta (hasta 6 veces) o con el botón Reintentar.
- **Certificado**: vence a los 2 años. Antes, repetir los pasos 1–2 y cambiar `ARCA_CERT` / `ARCA_KEY`.
- El ticket de acceso de ARCA (dura 12 h) se guarda cifrado en `arca_config/ta-prod`.
