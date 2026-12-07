# Cierre técnico M010 — Gestión de fase de inversión

**Proyecto:** dotBEP-PE  
**Repositorio:** `Pajares/BIM-Ca`  
**Rama:** `develop`  
**Fecha de cierre de pruebas:** 2026-12-07  
**Entorno validado:** `dotBEP_PE_M005_TEST`  
**Estado:** pruebas funcionales aprobadas en TEST; controles de autorización y política de transición definidos para implementación posterior.

> Este documento registra el resultado observado en TEST y define los controles siguientes. No afirma que la autorización por roles, la matriz de transiciones o la integración API estén implementadas.

## 1. Alcance de M010

M010 incorpora a `proyectos.Inversion` la fase vigente de la inversión y el procedimiento `proyectos.CambiarFaseInversion` para cambiarla con control de concurrencia y registro histórico.

Objetos verificados en TEST:

- `proyectos.FaseInversion`: catálogo de cuatro fases.
- `proyectos.Inversion.FaseInversionId`: columna `INT NULL`.
- `FK_Inversion_FaseInversion`: clave foránea habilitada y confiable.
- `proyectos.HistorialFase`: registro de cambios.
- `proyectos.CambiarFaseInversion`: procedimiento almacenado.

Catálogo observado:

| Id | Código | Nombre |
|---:|---|---|
| 1 | PROGRAMACION | Programación multianual |
| 2 | FORMULACION | Formulación y evaluación |
| 3 | EJECUCION | Ejecución |
| 4 | FUNCIONAMIENTO | Funcionamiento |

La fase se mantiene separada de `proyectos.Inversion.Estado`. La fase representa el ciclo de inversión; el estado representa la condición operativa del registro. Un cambio de fase no debe modificar automáticamente el estado de la inversión ni el estado de un expediente o entregable.

## 2. Resultado de pruebas funcionales

Ejecución reportada por el usuario en `dotBEP_PE_M005_TEST`, mediante el script M010.10:

| Prueba | Caso | Resultado observado |
|---|---|---|
| F01 | Asignación inicial `NULL → 2` | Correcto |
| F02 | Transición `2 → 3` | Correcto |
| F03 | Fase destino inexistente | Rechazo 51123 |
| F04 | Fase destino inactiva | Rechazo 51123 |
| F05 | Inversión inexistente | Rechazo 51124 |
| F06 | `rowversion` obsoleta | Rechazo 51125 |
| F07 | Fase destino igual a la vigente | Rechazo 51126 |
| F08 | Exactamente dos eventos históricos | Correcto |
| F09 | La fase sigue siendo 3 tras rechazos | Correcto |
| F10 | Limpieza de datos sintéticos | Correcto |

**Resumen observado:** 10 pruebas correctas, 0 fallidas.

Evidencia de las dos operaciones correctas:

- F01: fase anterior `NULL`, fase nueva `2`; se generó un identificador de historial y una nueva `rowversion`.
- F02: fase anterior `2`, fase nueva `3`; se generó otro identificador de historial y otra `rowversion`.

Estado final reportado:

| Control | Resultado |
|---|---:|
| Entidades sintéticas residuales | 0 |
| Inversiones sintéticas residuales | 0 |
| Historial sintético residual | 0 |
| Fase 4 activa | 1 |
| Transacciones abiertas | 0 |
| Error de limpieza | NULL |

La prueba F04 desactivó temporalmente la fase 4 y la restauró a activa. El resultado final confirmó `Activo = 1`.

### 2.1 Qué demuestra y qué no demuestra

Las pruebas demuestran el comportamiento funcional descrito para los casos ejecutados en TEST. No demuestran todavía:

- autorización real del actor;
- pertenencia del actor al proyecto;
- separación de funciones;
- cumplimiento de una matriz de transiciones;
- atomicidad bajo un fallo forzado específicamente durante la inserción del historial;
- integración con API o interfaz;
- despliegue en DEV, QA o PROD.

No se debe interpretar el resultado 10/10 como aprobación de producción.

## 3. Política de fases y transiciones propuesta

La política funcional propuesta para el flujo ordinario es avanzar secuencialmente:

| Fase origen | Fase destino | Flujo ordinario |
|---|---|---|
| Sin fase (`NULL`) | 1–4 | Solo asignación inicial autorizada y sustentada |
| 1 PROGRAMACION | 2 FORMULACION | Permitida |
| 2 FORMULACION | 3 EJECUCION | Permitida |
| 3 EJECUCION | 4 FUNCIONAMIENTO | Permitida |
| 1 | 3 o 4 | No permitida: salto de fase |
| 2 | 4 | No permitida: salto de fase |
| 2, 3 o 4 | Fase anterior | No permitida en flujo ordinario |
| Cualquier fase | Misma fase | Rechazada como operación sin cambio |

### 3.1 Asignación inicial

La asignación inicial desde `NULL` no debe asumir siempre la fase 1:

- Para una inversión nueva que inicia el ciclo, la fase inicial esperada será PROGRAMACION.
- Para una inversión preexistente incorporada al sistema, se podrá asignar la fase que corresponda a su situación oficial comprobada.
- La asignación inicial requiere permiso específico, referencia de la fuente y evidencia documental o referencia institucional.
- La fase no se inferirá exclusivamente de la fecha, del estado operativo del registro ni del nombre del proyecto.

### 3.2 Rectificación excepcional

Una corrección hacia una fase anterior, un salto de fase o una rectificación de clasificación no será una transición ordinaria. Requerirá una operación excepcional separada con:

1. permiso específico de rectificación;
2. motivo obligatorio;
3. evidencia o referencia documental;
4. actor solicitante y actor autorizador identificados;
5. registro de fase anterior y nueva;
6. fecha UTC, correlación de solicitud y resultado;
7. revisión independiente cuando la matriz RACI del proyecto lo exija.

No se debe habilitar una opción genérica para editar directamente `FaseInversionId`.

### 3.3 Alcance de la fase

El cambio de fase no significa que la plataforma haya aprobado un expediente técnico, un entregable, una viabilidad, una contratación o una decisión oficial de Invierte.pe. dotBEP-PE conserva referencias y evidencias; no sustituye los sistemas ni las atribuciones oficiales.

## 4. Controles de autorización requeridos en la API

La API debe ser la frontera de seguridad. La interfaz puede ocultar acciones no autorizadas, pero esa ocultación no sustituye la validación del servidor.

Antes de invocar el procedimiento, el servicio de aplicación debe:

1. validar la autenticación y vigencia de la identidad;
2. obtener el identificador del actor desde las claims verificadas del token o proveedor de identidad;
3. comprobar que el actor está activo y pertenece al ámbito institucional/proyecto correspondiente;
4. comprobar el permiso para la acción concreta;
5. validar que la fase destino existe y está activa;
6. validar la transición contra la matriz vigente;
7. exigir motivo y evidencia/referencia según el tipo de operación;
8. exigir la `rowversion` leída por el cliente para control de concurrencia;
9. invocar el procedimiento con los parámetros derivados de contexto confiable;
10. devolver conflicto de concurrencia o rechazo de regla sin reintentar silenciosamente.

El cliente no debe poder elegir libremente el valor de `UsuarioExternoId` para suplantar al actor. La API debe derivarlo de la identidad autenticada. El identificador de usuario que se registre debe ser estable y provenir del proveedor de identidad o de su correspondencia interna.

### 4.1 Permisos de aplicación propuestos

Los siguientes son códigos de permiso conceptuales, no roles ni tablas que ya existan:

| Permiso | Capacidad |
|---|---|
| `investment.phase.read` | Consultar fase e historial |
| `investment.phase.assign_initial` | Asignar fase cuando está en NULL |
| `investment.phase.advance` | Ejecutar una transición ordinaria permitida |
| `investment.phase.rectify` | Solicitar/ejecutar rectificación excepcional conforme al flujo de aprobación |
| `investment.phase.catalog.manage` | Administrar el catálogo; reservado a administración controlada |

Los permisos deben asignarse por organización/proyecto y vigencia, no como privilegios globales implícitos. Los nombres de roles institucionales concretos se definirán al implementar el modelo de identidad, contratos y membresías.

### 4.2 Segregación de funciones

- El productor o usuario que solicita un cambio no debe poder aprobar su propia rectificación excepcional cuando el flujo requiera revisión independiente.
- La administración del catálogo debe separarse de la operación diaria de inversiones.
- Los workers y validadores automáticos no pueden autorizar ni aprobar cambios de fase.
- Cada decisión debe poder reconstruirse con actor, acción, objeto, versión, fecha, motivo y evidencia.

## 5. Responsabilidades de API y base de datos

**API / servicio de dominio**

- autenticación y autorización;
- ámbito de proyecto y organización;
- matriz de transiciones;
- requisitos de motivo/evidencia;
- separación de funciones;
- trazabilidad de solicitud y correlación.

**SQL Server / procedimiento**

- validar parámetros obligatorios;
- comprobar que el destino existe y está activo;
- aplicar la actualización con `rowversion`;
- insertar el historial dentro de la misma transacción;
- devolver la nueva `rowversion`;
- rechazar concurrencia, inexistencia y operación sin cambio;
- aplicar la matriz de transición como defensa en profundidad, una vez aprobada e implementada.

La API no debe confiar en que el procedimiento actual autoriza al actor: el procedimiento actual no consulta una tabla de permisos ni valida membresía de proyecto.

## 6. Hallazgos técnicos que bloquean promoción

### 6.1 Guardia de base de datos específica de TEST

La definición actual verificada del procedimiento contiene una comprobación equivalente a:

`IF DB_NAME() <> N'dotBEP_PE_M005_TEST' THROW ...`

Esta protección impide ejecutar la misma definición sin cambios en DEV, QA o PROD. Es adecuada como barrera temporal de la prueba aislada, pero **bloquea la promoción directa**.

Antes de desplegar, la migración de cada entorno debe verificar explícitamente la base destino y los objetos requeridos; la definición funcional del procedimiento no debe quedar atada al nombre de la base TEST. La migración de despliegue debe tener una precondición inequívoca para impedir ejecutar en una base equivocada.

### 6.2 Matriz no implementada en el procedimiento

La definición actual permite cualquier fase destino activa, sujeto a concurrencia y a que no sea la fase vigente. Por tanto, el comportamiento observado no impide por sí mismo saltos ni retrocesos de fase.

La matriz de la sección 3 es una política propuesta para el siguiente cambio. No se debe afirmar que está aplicada hasta que se implemente y se pruebe en TEST.

### 6.3 Auditoría y evidencia

El historial actual registra actor externo, referencia y observación, pero estos campos son opcionales en la firma del procedimiento y no equivalen por sí solos a una autorización. La API deberá exigirlos según la operación y asociar evidencia y correlación. Se evaluará si el esquema requiere campos adicionales o un evento de auditoría relacionado.

### 6.4 Prueba de atomicidad ante fallo de historial

Las pruebas confirmaron dos eventos exitosos y varios rechazos sin eventos adicionales. Falta una prueba negativa que provoque deliberadamente un fallo al insertar el historial y compruebe que la actualización de fase se revierte. Esta prueba debe realizarse únicamente en TEST, con mecanismo temporal controlado y limpieza comprobada.

### 6.5 Reconciliación del esquema de referencia

El script inicial `database/sql/001_inversiones_expedientes.sql` y los documentos físicos son una línea base anterior. La estructura observada en TEST para M010 tiene longitudes y precisiones distintas en algunas columnas. Antes de consolidar una migración reproducible, comparar el esquema real de TEST con el DDL versionado y documentar todas las diferencias; no regenerar ni reejecutar M001/M002 sobre la base ya migrada.

## 7. Secuencia de implementación pendiente

| Orden | Actividad | Entorno | Criterio de salida |
|---:|---|---|---|
| 1 | Consolidar diferencias DDL y migración M010 reproducible | Revisión de código | Script versionado, idempotencia/precondiciones y rollback documentados |
| 2 | Retirar la guardia fija de TEST de la definición desplegable | TEST primero | Precondición de entorno en migración; procedimiento portable |
| 3 | Implementar matriz de transición en servicio y SQL | TEST | Pruebas positivas y negativas para saltos, retrocesos y asignación inicial |
| 4 | Implementar identidad, membresía y permisos por proyecto | TEST | Pruebas de usuario no autenticado, sin membresía, sin permiso y permiso válido |
| 5 | Implementar rectificación excepcional y segregación | TEST | Solicitante/aprobador, evidencia y auditoría verificables |
| 6 | Probar atomicidad ante fallo de historial | TEST | Fase sin cambio y cero evento parcial tras el fallo |
| 7 | Integrar API e interfaz con `rowversion` | TEST | Conflicto concurrente presentado sin sobrescritura |
| 8 | Revisión funcional y técnica | QA, después de aprobación de TEST | Evidencias, acta y plan de reversión |
| 9 | Promoción controlada | DEV/QA/PROD según proceso | Backup, migración aprobada, validación y rollback |

No ejecutar las actividades 2–9 automáticamente ni modificar DEV/QA/PROD como consecuencia de este cierre documental. Cada promoción requiere su propia validación y control de cambio.

## 8. Criterio de cierre

**M010 queda cerrado como incremento de esquema y comportamiento funcional probado en TEST**, con 10/10 pruebas reportadas y sin residuos.

**M010 no queda autorizado para producción ni para promoción a DEV/QA** hasta cerrar los bloqueos y pendientes de la sección 6 y completar la secuencia de la sección 7.

## 9. Referencias internas

- `docs/architecture.md`: frontera de seguridad en API, segregación de funciones y automatización controlada.
- `docs/data-model.md`: membresía de proyecto, workflows, auditoría y separación entre revisión y aprobación.
- `docs/sqlserver-physical-model.md`: controles transaccionales que requieren lógica adicional.
- `database/sql/001_inversiones_expedientes.sql`: línea base inicial de inversión, fase e historial.
- Evidencia de ejecución M010.10 en `dotBEP_PE_M005_TEST`, reportada el 2026-12-07.

## 10.1 Contrato de API para el cambio de fase

Se incorpora la especificación `docs/contracts/investment-phase-api.md`, que define las operaciones de consulta, avance ordinario y rectificación excepcional; permisos por ámbito; matriz propuesta; validación de `rowversion`; mapeo de errores HTTP; y pruebas de aceptación de la API.

El contrato es diseño, no implementación. El repositorio todavía no contiene una API de inversiones donde integrar estos controles.

## 10. Diagnóstico previo a la migración portable

Se incorpora el script de solo lectura:

`database/sql/diagnostics/010_m010_schema_reconciliation.sql`

Debe ejecutarse en `dotBEP_PE_M005_TEST` y conservarse su salida completa. Captura propiedades de la base, columnas y tipos físicos, restricciones, claves foráneas, índices, parámetros y definición del procedimiento. No modifica objetos ni datos.

La salida es el insumo obligatorio para comparar el esquema real con `001_inversiones_expedientes.sql` y diseñar una migración M010 portable sin asumir que el DDL inicial coincide con el esquema desplegado.

## 11. Nota de coherencia documental

`docs/architecture.md` todavía contiene referencias a PostgreSQL, mientras que el modelo físico y la implementación M010 trabajada para este entorno usan SQL Server. Esta discrepancia documental debe reconciliarse en una tarea de arquitectura independiente; este documento no cambia la decisión tecnológica ni el DDL general.


## 12. Migración M010.11 preparada para TEST

Se incorpora `database/sql/011_m010_portable_phase_management.sql` en la rama `develop`.

La migración:
- comprueba que el destino sea exactamente `dotBEP_PE_M005_TEST` y valida los objetos, columnas y FK requeridos;
- elimina la dependencia del nombre de TEST dentro de la definición del procedimiento;
- conserva el rechazo de transacciones externas;
- permite asignación inicial desde `NULL` a una fase activa, sujeta a autorización y evidencia obligatorias en la API;
- exige avance ordinario de exactamente una posición según `FaseInversion.Orden`;
- rechaza saltos y retrocesos con error 51127;
- usa parámetros `NVARCHAR(MAX)` y valida con `DATALENGTH` los límites reales de las columnas de historial, rechazando excesos con error 51128 antes de modificar la inversión;
- conserva la transacción atómica, el historial y el control de `rowversion`.

**Estado:** archivo versionado; todavía no ejecutado por el usuario en SQL Server. No se afirma que M010.11 esté aplicado ni probado. La autorización por actor, la evidencia obligatoria y el flujo excepcional de rectificación siguen pendientes en la API. La prueba forzada de rollback ante fallo de historial también sigue pendiente.


### Hardening previo a la ejecución de M010.11

La revisión adicional del archivo `011_m010_portable_phase_management.sql` corrigió dos puntos de seguridad operativa:

- Las precondiciones de longitudes ahora usan `ISNULL(COL_LENGTH(...), -1)`, de modo que una columna ausente no pueda pasar inadvertida por la lógica ternaria de SQL Server.
- Se eliminó la transacción de despliegue abierta entre separadores `GO`. El único cambio de esquema es `ALTER PROCEDURE`, que SQL Server aplica atómicamente; así se evita dejar una transacción de despliegue abierta si falla la compilación de un lote posterior.

La versión revisada está versionada en `develop`. Estas correcciones fueron verificadas leyendo el archivo publicado en GitHub; no equivalen a una ejecución ni a una prueba en SQL Server.
