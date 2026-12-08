# ADR-003 — Mapa de integración de concurrencia optimista en el motor dotBEP

**Estado:** análisis de implementación; integración bloqueada por dependencia externa  
**Fecha:** 2026-12-07  
**Rama de trabajo:** `feature/workflow-instance-store-design`  
**Paquete ensayado:** `@dotbep/core@0.2.24`  
**Contrato relacionado:** ADR-002 — Versioned Instance Store Contract

## 1. Objetivo

Documentar las rutas reales de lectura y escritura del motor para determinar qué cambios exige la concurrencia optimista (CAS), sin introducir un adaptador que simule control de versiones ni alterar el contrato de dominio `WorkflowInstance`.

Este documento es un mapa técnico. No implementa el motor, no modifica la dependencia instalada y no habilita persistencia productiva.

## 2. Base de inspección y reproducibilidad

La rama de compatibilidad de este repositorio fija `@dotbep/core` en la versión exacta `0.2.24` en `packages/dotbep-compat-test/package.json`.

Se inspeccionó el repositorio público del paquete en el commit:

- Repositorio: https://github.com/HoyosJuan/dotbep
- Commit inspeccionado: `b5f0ce02fe87fa8d2667596a28ec1a0b28673e28`
- Versión declarada en `package.json`: `0.2.24`

Archivos de referencia (solo lectura):

- [Engine.ts](https://github.com/HoyosJuan/dotbep/blob/b5f0ce02fe87fa8d2667596a28ec1a0b28673e28/src/runtime/Engine.ts)
- [types.ts](https://github.com/HoyosJuan/dotbep/blob/b5f0ce02fe87fa8d2667596a28ec1a0b28673e28/src/runtime/types.ts)
- [MemoryStorage.ts](https://github.com/HoyosJuan/dotbep/blob/b5f0ce02fe87fa8d2667596a28ec1a0b28673e28/src/runtime/MemoryStorage.ts)
- [package.json](https://github.com/HoyosJuan/dotbep/blob/b5f0ce02fe87fa8d2667596a28ec1a0b28673e28/package.json)

La inspección del código público sirve para identificar arquitectura y puntos de integración. No se copia ni incorpora código fuente de ese repositorio. El paquete no declara un campo `license` en el `package.json` inspeccionado y el árbol raíz consultado no mostró un archivo de licencia; por ello, cualquier fork o redistribución de código debe esperar autorización/licencia expresa del titular.

## 3. Contrato actual observado

El contrato `InstanceStore` tiene cuatro operaciones:

- `listInstances()`
- `getInstance(instanceId)`
- `saveInstance(instance)`
- `deleteInstance(instanceId)`

La escritura no recibe token esperado y no devuelve una versión nueva. `Engine.init()` guarda el adaptador como `InstanceStore`; las operaciones públicas del motor usan ese contrato directamente.

Consecuencia: un adaptador externo que solo implemente los cuatro métodos no puede saber qué versión leyó el motor antes de llamar a `saveInstance(instance)`. No puede implementar CAS genuino ni distinguir una escritura actual de una escritura obsoleta de forma general.

## 4. Inventario de rutas de persistencia

Las ubicaciones siguientes corresponden al `Engine.ts` del commit fijado en la sección 2.

| Ruta pública / interna | Lectura | Escritura(s) | Requisito CAS |
|---|---|---|---|
| `workflows.create()` / `_create` | No lee instancia existente | Guarda al finalizar; puede guardar antes/durante la cadena de automatizaciones | Crear con inserción exclusiva (`expectedVersion = null`); conservar token nuevo después de cada guardado intermedio |
| `workflows.emit()` / `_emit` — evento denegado | Lee instancia | Guarda el registro `transitionDenied` | CAS con la versión leída, aun cuando no hubo transición |
| `workflows.emit()` / `_emit` — transición aceptada | Lee instancia | Guarda al final; la cadena de automatizaciones puede hacer escrituras intermedias | Un único contexto versionado debe acompañar toda la operación y actualizar su token después de cada escritura |
| `_runAutomationChain` — llegada a nodo automation | Recibe instancia calculada | Guarda antes de ejecutar el handler | Guardado CAS con el token vigente del contexto de operación |
| `_runAutomationChain` — intento fallido | Recibe instancia calculada | Guarda `automationAttempt` fallido | CAS y propagación del conflicto |
| `_runAutomationChain` — evento de automatización denegado | Recibe instancia calculada | Guarda `transitionDenied` | CAS y propagación del conflicto |
| `workflows.cancel()` / `_cancel` | Lee instancia | Guarda cancelación | Lectura versionada y eliminación lógica mediante CAS |
| `workflows.retryAutomation()` / `_retryAutomation` | Lee instancia | La cadena puede guardar varias veces; luego guarda resultado final | Mismo contexto versionado en helper y llamador; no reiniciar con token antiguo |
| `workflows.revertAutomation()` / `_revertAutomation` | Lee instancia | Guarda reversión | CAS con token de lectura |
| `workflows.delete()` / `_delete` | No lee versión | Elimina directamente por ID | Debe leer token y ejecutar eliminación condicional; no permitir delete incondicional en modo versionado |

### 4.1 Lecturas sin mutación

`workflows.get()`, `list()`, `getStatus()` y `resolveContext()` consultan el almacén y no escriben. En modo versionado pueden seguir devolviendo el dominio sin exponer el token al consumidor, salvo que una API administrativa requiera explícitamente una vista versionada.

### 4.2 Recuento de puntos de acceso

En el archivo inspeccionado se identificaron:

- 10 llamadas a `saveInstance`.
- 8 llamadas a `getInstance`.
- 1 llamada a `listInstances`.
- 1 llamada a `deleteInstance`.

Los puntos internos de `_runAutomationChain` son especialmente importantes: el mismo helper es utilizado por creación, emisión de eventos y reintento de automatización. Refactorizar únicamente `_emit` dejaría rutas mutadoras sin protección.

## 5. Diseño de integración requerido

### 5.1 Contexto interno versionado

El motor debe manejar un contexto privado equivalente a:

```ts
interface InstanceOperationContext {
  instance: WorkflowInstance;
  version: InstanceVersion | null;
}
```

Este tipo es ilustrativo; no es una API implementada. El token no debe añadirse a `WorkflowInstance`, a `history` ni al JSON de dominio.

### 5.2 Primitivas privadas centralizadas

La futura implementación debe centralizar las operaciones internas:

- Lectura versionada: devuelve instancia y token de una misma lectura.
- Inserción: exige ausencia y devuelve token inicial.
- Actualización: exige token actual y devuelve el token siguiente.
- Eliminación: exige token actual.
- Conflicto: error tipado que llega a la capa llamadora sin convertirse en éxito.

Toda escritura intermedia debe actualizar el token del mismo contexto antes de continuar. El helper de automatizaciones no debe recibir solo una instancia desnuda si va a persistirla varias veces.

### 5.3 Compatibilidad

El motor debe tener un modo explícito:

- **Versionado requerido:** rechaza adaptadores que no implementen el contrato versionado.
- **Legado/escritor único:** mantiene el contrato antiguo únicamente donde el despliegue garantice un solo escritor y esa elección esté declarada.

No se debe detectar silenciosamente la ausencia de CAS y degradar a last-write-wins.

## 6. Efectos externos y ventanas de inconsistencia

CAS en la última escritura no hace atómica toda la operación del motor.

La inspección muestra que:

1. En creación, un trigger puede ejecutarse antes de crear/guardar la instancia.
2. Los efectos de inicio se ejecutan antes de la escritura final de creación.
3. En emisión, los efectos se ejecutan antes de la escritura final de la instancia.
4. En la cadena de automatizaciones, el motor persiste la llegada al nodo antes de ejecutar el handler; posteriormente puede ejecutar efectos y hacer nuevas escrituras.
5. Un conflicto posterior a un efecto externo no revierte ese efecto.

Por ello, el conflicto CAS debe impedir la sobrescritura, pero la recuperación necesita una estrategia independiente: idempotencia, claves de deduplicación, registro durable de efectos y/o outbox/inbox. No se debe reintentar automáticamente la operación completa tras un conflicto si puede volver a ejecutar un efecto o una automatización.

## 7. Cobertura de pruebas necesaria para el motor versionado

La suite futura debe cubrir, como mínimo:

1. Dos instancias independientes del motor comparten el mismo almacén versionado.
2. Dos `emit()` desde el mismo snapshot: una escritura gana y la otra recibe conflicto; el historial ganador conserva una sola transición.
3. Dos cancelaciones concurrentes: solo una puede confirmar el cambio.
4. `emit()` contra `cancel()`: no se pierde ninguna actualización ni se permite transición posterior sobre estado cancelado.
5. Reintento y reversión de automatización con token obsoleto.
6. Evento denegado concurrente con transición válida: el registro de denegación no debe sobrescribir el cambio válido.
7. Creación duplicada: la inserción exclusiva rechaza el segundo identificador.
8. Eliminación concurrente con actualización: delete obsoleto no elimina el estado nuevo.
9. Conflicto en cada escritura intermedia de la cadena de automatización.
10. Efectos externos: conflicto posterior al efecto no provoca duplicación al recuperar.
11. Lectura después de reinicio del proceso y concurrencia entre procesos.
12. Modo legado: solo funciona cuando está explícitamente seleccionado.

La prueba actual `workflow-instance-engine-concurrency.test.ts` debe conservarse como regresión del fallo original, y añadirse su contraparte con motor versionado. No debe sustituirse por pruebas del adaptador aislado.

## 8. Bloqueo actual y decisión

La rama `Pajares/BIM-Ca` contiene pruebas de compatibilidad, pero no contiene el código fuente de `@dotbep/core`. La dependencia instalada es una distribución externa. El adaptador antiguo no transporta token y el motor no expone hooks públicos para interceptar el contexto interno de cada operación.

Por tanto, **no es técnicamente correcto afirmar que la integración CAS pueda implementarse solo dentro de este repositorio**. Hacer un wrapper de `saveInstance(instance)`, un mutex local o una comparación heurística del historial no ofrece CAS distribuido y podría ocultar actualizaciones perdidas.

Para continuar con implementación real se requiere una de estas condiciones:

1. El titular acepta el cambio en el repositorio fuente y publica una versión experimental del motor con soporte versionado.
2. El titular concede autorización/licencia para mantener un fork que incluya el código del motor.
3. Se acuerda una extensión oficial del contrato y un plan de compatibilidad con los mantenedores.

Hasta entonces, el estado correcto es **diseño preparado; integración del motor bloqueada por dependencia externa**.

## 9. Límites de este trabajo

- No se modifica el repositorio upstream.
- No se copia código fuente del paquete externo.
- No se cambia la versión de `@dotbep/core`.
- No se crea adaptador SQL ni DDL.
- No se conecta a SQL Server ni a bases TEST/DEV.
- No se fusiona el PR #1.
- No se declara resuelto el riesgo de concurrencia en el motor actual.
