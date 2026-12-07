# Contrato de aplicación — Cambio de fase de inversión

**Estado:** contrato propuesto para implementar en la API; no representa endpoints ya desplegados.  
**Módulo:** dotBEP-PE / inversiones.  
**Persistencia:** SQL Server 2025.  
**Relacionado:** `docs/m010-phase-management.md`.

## 1. Objetivo

Definir el contrato de aplicación para consultar y solicitar cambios de fase de una inversión. La API es la frontera de autenticación y autorización. El procedimiento SQL `proyectos.CambiarFaseInversion` conserva la responsabilidad de actualización concurrente e historial transaccional.

El endpoint no aprueba expedientes, entregables, viabilidad, contratación ni decisiones oficiales de Invierte.pe.

## 2. Operaciones

### 2.1 Consultar fase e historial

`GET /api/investments/{investmentId}/phase`

Permiso requerido: `investment.phase.read`.

Respuesta conceptual:

```json
{
  "investmentId": "uuid",
  "currentPhase": {
    "id": 3,
    "code": "EJECUCION",
    "name": "Ejecución"
  },
  "rowVersion": "base64-rowversion",
  "history": [
    {
      "historyId": "uuid",
      "previousPhaseId": 2,
      "newPhaseId": 3,
      "changedAt": "2026-12-07T17:00:00Z",
      "actorId": "issuer-subject",
      "reference": "external-reference",
      "observation": "justification"
    }
  ]
}
```

La respuesta debe devolver la `rowVersion` vigente en una representación reversible y validada. No exponer el valor como entero ni convertirlo a fecha.

### 2.2 Asignación inicial o avance ordinario

`POST /api/investments/{investmentId}/phase-changes`

Permisos requeridos según el caso:

- `investment.phase.assign_initial` cuando la fase actual es `NULL`.
- `investment.phase.advance` para una transición ordinaria.

Cuerpo conceptual:

```json
{
  "targetPhaseId": 2,
  "expectedRowVersion": "base64-rowversion",
  "reference": "document-or-system-reference",
  "reason": "Justificación del cambio",
  "evidenceReferences": [
    "document-reference-or-uri"
  ]
}
```

Reglas del cuerpo:

- `targetPhaseId`: obligatorio, entero positivo.
- `expectedRowVersion`: obligatorio; decodificar y validar exactamente 8 bytes.
- `reference`: obligatoria para cambios de fase.
- `reason`: obligatoria y no vacía.
- `evidenceReferences`: una o más referencias cuando el procedimiento institucional lo requiera; la API valida acceso y existencia según el repositorio de evidencias.
- No aceptar `actorId`, `UsuarioExternoId`, `approvedBy` ni roles desde el cuerpo.

La API obtiene el identificador estable del actor desde la identidad autenticada y lo pasa al procedimiento como `@UsuarioExternoId`. La API construye la correlación de solicitud desde middleware de trazabilidad; no confía en una identidad declarada por el cliente.

### 2.3 Rectificación excepcional

La rectificación no se implementa como un parámetro `force=true` en la operación ordinaria.

Ruta propuesta:

`POST /api/investments/{investmentId}/phase-corrections`

Debe utilizar un flujo de solicitud y decisión separado, con permiso `investment.phase.rectify`, motivo, evidencia, actor solicitante, actor autorizador distinto cuando aplique segregación, decisión y trazabilidad. La operación de escritura final se ejecutará solo después de verificar la autorización y la política aprobada.

No implementar este endpoint hasta que se definan el workflow institucional y el modelo de aprobaciones.

## 3. Matriz ordinaria de transición

La política propuesta es secuencial:

| Fase actual | Destino | Resultado |
|---|---:|---|
| `NULL` | 1–4 | Requiere permiso de asignación inicial y evidencia de fase real |
| 1 PROGRAMACION | 2 FORMULACION | Permitida |
| 2 FORMULACION | 3 EJECUCION | Permitida |
| 3 EJECUCION | 4 FUNCIONAMIENTO | Permitida |
| 1 | 3 o 4 | Rechazada |
| 2 | 4 | Rechazada |
| 2, 3 o 4 | Fase anterior | Rechazada en flujo ordinario |
| Cualquier fase | Misma fase | Rechazada como no-op |

La asignación desde `NULL` no debe forzarse a fase 1 para inversiones preexistentes. Debe basarse en fuente oficial o evidencia verificada. La política de asignación inicial para nuevas inversiones se configurará por tipo de proceso y no se inferirá solo por fecha o estado operativo.

Esta matriz es una regla propuesta y no está implementada en el procedimiento actual M010.

## 4. Autorización y contexto confiable

En cada solicitud, el servicio debe:

1. autenticar la identidad;
2. resolver el sujeto estable del proveedor de identidad;
3. comprobar usuario activo;
4. comprobar membresía vigente en el proyecto/ámbito de la inversión;
5. comprobar permiso de acción en ese ámbito;
6. comprobar segregación de funciones cuando exista una aprobación;
7. comprobar que la fase destino está activa;
8. comprobar la matriz de transición;
9. validar motivo, referencia y evidencia;
10. invocar SQL usando parámetros confiables y la `rowVersion` esperada.

La autorización se aplica en cada solicitud, no solo al iniciar sesión. La interfaz puede ocultar acciones, pero el backend siempre vuelve a comprobarlas.

La capa de persistencia debe usar una identidad de servicio con permisos mínimos. El usuario de aplicación no debe recibir permisos directos de UPDATE sobre `proyectos.Inversion.FaseInversionId` ni de INSERT/UPDATE/DELETE sobre `proyectos.HistorialFase`.

## 5. Mapeo de errores y respuestas HTTP

| Condición | Respuesta sugerida | Tratamiento |
|---|---:|---|
| Cuerpo inválido o rowversion no válida | 400 | Validación de contrato |
| Sin autenticación | 401 | No ejecutar SQL |
| Sin permiso o membresía | 403 | No ejecutar SQL |
| Inversión inexistente | 404 | SQL 51124 |
| Fase destino inexistente/inactiva | 422 | SQL 51123 |
| Conflicto de concurrencia | 409 | SQL 51125; devolver instrucción de recarga |
| Destino igual a fase actual | 409 | SQL 51126 |
| Transición no permitida por matriz | 422 | Rechazo de regla de dominio, antes de SQL |
| Error inesperado | 500 | Correlation ID y registro seguro |

No devolver mensajes SQL sin filtrar ni nombres internos de objetos al cliente. Registrar el código SQL y la correlación en telemetría interna.

## 6. Respuesta exitosa

`200 OK`:

```json
{
  "investmentId": "uuid",
  "previousPhaseId": 2,
  "newPhaseId": 3,
  "historyId": "uuid",
  "rowVersion": "new-base64-rowversion",
  "changedAt": "2026-12-07T17:00:00Z",
  "correlationId": "uuid"
}
```

La API solo informa éxito después de que el procedimiento confirme la transacción. La nueva `rowVersion` se devuelve para la siguiente operación concurrente del cliente.

## 7. Reglas de persistencia

- Invocar `proyectos.CambiarFaseInversion` directamente; no envolverlo en una transacción externa porque el procedimiento rechaza `@@TRANCOUNT <> 0`.
- No usar `INSERT ... EXEC` para capturar su conjunto de resultados.
- Leer el conjunto de resultados directo y mapearlo a DTO.
- No actualizar `FaseInversionId` por SQL ad hoc desde endpoints.
- No reintentar automáticamente un conflicto de `rowversion`.
- Mantener fase y `Estado` operativo como conceptos separados.
- La transacción del procedimiento debe persistir actualización e historial atómicamente.

## 8. Pruebas de aceptación de API

1. Sin token: 401 y cero invocaciones SQL.
2. Usuario autenticado sin membresía: 403 y cero invocaciones SQL.
3. Miembro sin permiso de fase: 403 y cero invocaciones SQL.
4. Permiso válido y transición 1→2: 200, historial creado y nueva rowversion.
5. Fase inactiva: 422, fase sin cambio.
6. Salto de fase: 422, fase sin cambio.
7. Rowversion obsoleta: 409, fase sin sobrescritura.
8. Mismo actor intenta autoaprobar rectificación: rechazo conforme a segregación.
9. Error de inserción de historial: rollback de la fase y cero evento parcial.
10. Acceso a inversión de otro ámbito: 403/404 según política de no divulgación, sin invocar el procedimiento.

## 9. Dependencias pendientes

Este contrato requiere antes de implementación:

- modelo de identidad y proveedor de autenticación;
- tablas/servicios de organización, proyecto y membresía;
- catálogo de permisos y asignaciones con vigencia;
- definición del workflow excepcional y matriz RACI;
- reconciliación del esquema físico real de TEST;
- procedimiento portable sin guardia fija del nombre de base;
- estrategia de auditoría y correlación persistente.

Hasta completar estas dependencias, este archivo es una especificación de diseño, no una evidencia de controles implementados.
