# ADR-001 — Persistencia del motor de workflows

**Estado:** propuesto; no implementado  
**Fecha:** 2026-12-07  
**Rama:** `feature/workflow-instance-store-design`  
**Ámbito:** integración de `@dotbep/core@0.2.24` con SQL Server 2025 en dotBEP-PE

## Contexto

El repositorio contiene una prueba de compatibilidad del motor de workflows. En `packages/dotbep-compat-test/test/workflow.test.ts`, `SharedMapStore` implementa `InstanceStore` usando un `Map<string, WorkflowInstance>` compartido entre adaptadores. La prueba comprueba operaciones del motor y recuperación al reinicializarlo mientras el mismo mapa sigue vivo. No comprueba persistencia en disco, recuperación tras terminar el proceso ni concurrencia entre procesos.

La base de prueba dispone de nueve tablas en el esquema SQL `workflow`. Estas representan el proceso institucional de revisión (instancias de revisión, ciclos, revisiones, observaciones, respuestas, verificaciones y decisiones). No son un almacén genérico del objeto `WorkflowInstance`.

## Decisión

Mantener separados:

1. **Motor genérico:** instancias y estado interno de `@dotbep/core`.
2. **Dominio institucional:** tablas existentes del esquema `workflow`.
3. **Aplicación/API:** autenticación, autorización por proyecto, RACI, segregación de funciones, validación y auditoría.

El adaptador SQL, cuando se implemente, será la única pieza que traduzca el contrato público `InstanceStore` a persistencia SQL Server. No se expondrán directamente las operaciones del motor a clientes ni se permitirá que el motor sustituya las políticas institucionales.

No se reutilizará `workflow.InstanciaRevision` como tabla genérica ni se alterarán las nueve tablas existentes para almacenar el estado serializado del motor.

## Modelo de persistencia propuesto

Crear un área de persistencia independiente (nombre de esquema tentativo: `workflow_engine`) y una tabla de instancias con estos conceptos:

| Campo lógico | Propósito | Definición pendiente |
|---|---|---|
| Identificador de instancia | Clave estable que recibe `getInstance(id)` | Tipo y longitud exactos del contrato público |
| Payload JSON | Representación completa y reversible de `WorkflowInstance` | Validar serialización real y propiedades no JSON |
| Versión de formato | Permitir evolucionar el envelope persistido | Política de migración/versionado |
| Fecha de creación | Diagnóstico y retención | UTC |
| Fecha de actualización | Diagnóstico y retención | UTC |
| Token de concurrencia | Detectar escrituras obsoletas | Resolver limitación del contrato `InstanceStore` |

La tabla no debe diseñarse ni migrarse hasta inspeccionar las declaraciones TypeScript exactas distribuidas en `@dotbep/core@0.2.24` y confirmar que el objeto completo puede serializarse y reconstruirse sin pérdida. No se presupone que los identificadores, estados, historial o contexto tengan una forma distinta de la demostrada por los tipos.

El JSON persistido deberá incluir un envelope versionado. La aplicación debe rechazar de forma controlada versiones desconocidas o payloads corruptos; nunca reemplazarlos por una instancia vacía.

## Hallazgo crítico: concurrencia

El contrato observado de `InstanceStore` expone `saveInstance(instance)`, pero no muestra un parámetro de versión esperada ni una operación compare-and-swap.

Un token SQL (`rowversion`) por sí solo no evita que dos procesos carguen la misma versión y el segundo sobrescriba el cambio del primero si el adaptador no conoce la versión que leyó el motor.

Por tanto, antes de producción debe elegirse y probarse una de estas alternativas:

- ampliar formalmente el contrato del store o envolverlo con una operación de actualización condicional que transporte la versión leída;
- garantizar exclusión mutua distribuida por instancia durante todo el ciclo leer-modificar-guardar;
- demostrar en el motor una estrategia de serialización equivalente que abarque todos los procesos que comparten la base.

Un bloqueo en memoria dentro de un único proceso no resuelve concurrencia entre procesos. No se aceptará una implementación que silenciosamente aplique last-write-wins.

## Requisitos del adaptador

- Implementar exactamente los métodos y tipos publicados por `InstanceStore`; no inventar propiedades ni asumir que el tipo es JSON plano.
- Usar parámetros SQL y consultas parametrizadas.
- Guardar y recuperar el objeto completo sin pérdida semántica.
- Ejecutar cada escritura de forma atómica.
- Definir el comportamiento de `deleteInstance` y de instancias inexistentes de acuerdo con el contrato real.
- Definir límites de tamaño del payload y manejo de errores de serialización.
- No guardar secretos, tokens de acceso ni credenciales dentro del payload.
- No confundir historial interno del motor con auditoría institucional.
- No habilitar `skipRaci` fuera de pruebas aisladas.
- Mantener credenciales SQL fuera del paquete de dominio y usar una identidad de servicio de mínimo privilegio.

## Autorización y límites de confianza

La API deberá autenticar al actor y comprobar, en cada operación, membresía vigente, permisos, ámbito del proyecto, estado de la instancia y segregación de funciones. El actor no se aceptará desde campos arbitrarios del cuerpo HTTP.

Las operaciones de creación, emisión de eventos, cancelación y reintento deben pasar por servicios de aplicación. La UI no es frontera de seguridad. El motor de workflows no constituye por sí solo un sistema de autorización institucional.

## Relación con el esquema institucional `workflow`

Las tablas existentes seguirán representando el dominio de revisión. La relación entre una instancia genérica del motor y una instancia/ciclo/revisión institucional deberá ser explícita, con identificadores de correlación y reglas de ciclo de vida definidas. No se agregará una FK ni una columna de enlace hasta que se determine si la cardinalidad es 1:1, 1:N o N:1 y se identifique qué objeto gobierna el ciclo de vida.

Las decisiones institucionales y sus evidencias seguirán persistiendo en las entidades del dominio, no únicamente dentro del JSON del motor.

## Pruebas de aceptación obligatorias

1. Contrato: compilar contra los tipos exactos de `@dotbep/core@0.2.24`.
2. Round-trip: guardar y recuperar una instancia y comparar su estructura semántica completa.
3. Reinicio real: terminar el proceso Node.js, iniciar otro y recuperar la instancia desde SQL Server.
4. Operaciones: crear, emitir eventos, cancelar, listar, obtener y eliminar según el contrato real.
5. Fallos: interrupción durante escritura, payload inválido, versión desconocida y pérdida de conexión.
6. Concurrencia: dos procesos actualizando la misma instancia; ningún cambio se pierde silenciosamente.
7. Seguridad: usuario sin permiso no provoca escritura ni transición.
8. RACI: probar permisos y denegaciones con `skipRaci` desactivado.
9. Integridad: comprobar que no se altera ninguna de las nueve tablas institucionales por las operaciones genéricas del store.
10. Recuperación: verificar historial, estado y contexto después de reinicio.

## Secuencia de implementación

1. Inspeccionar `node_modules/@dotbep/core` en el entorno local y extraer las declaraciones `.d.ts` de `InstanceStore`, `WorkflowInstance` y el runtime.
2. Confirmar serialización, identificadores, semántica de lista/eliminación y errores del motor.
3. Resolver formalmente la concurrencia del contrato.
4. Aprobar el modelo SQL y recién entonces preparar una migración versionada.
5. Implementar el adaptador y pruebas unitarias.
6. Implementar pruebas de integración contra una base TEST aislada.
7. Integrar API, RACI y auditoría.
8. Revisar seguridad y operación antes de cualquier despliegue.

## Consecuencias

- Se evita acoplar el motor genérico al modelo institucional de revisiones.
- La persistencia puede evolucionar sin cambiar las tablas de negocio.
- La integración productiva queda bloqueada hasta resolver el contrato de concurrencia y comprobar la serialización real.
- Esta ADR no crea tablas, no modifica SQL y no declara que exista una implementación funcional.
