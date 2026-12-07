# ADR-001 — Persistencia del motor de workflows

**Estado:** propuesto; no implementado  
**Fecha:** 2026-12-07  
**Rama:** `feature/workflow-instance-store-design`  
**Ámbito:** integración de `@dotbep/core@0.2.24` con SQL Server 2025 en dotBEP-PE

## Contexto

El repositorio contiene pruebas de compatibilidad del motor de workflows. En `packages/dotbep-compat-test/test/workflow.test.ts`, `SharedMapStore` implementa `InstanceStore` usando un `Map<string, WorkflowInstance>` compartido entre adaptadores. Esa prueba comprueba operaciones del motor y recuperación al reinicializarlo mientras el mismo mapa sigue vivo; por sí sola no comprueba persistencia en disco ni concurrencia entre procesos.

Posteriormente se incorporaron pruebas experimentales independientes de serialización, recuperación entre procesos, contrato de concurrencia y concurrencia integrada con el motor. Sus resultados y límites se documentan en la sección **Evidencia experimental de las fases 1–4**. Estas pruebas no constituyen una implementación SQL ni demuestran concurrencia entre procesos o instancias de la aplicación.

La inspección local de las declaraciones distribuidas de `@dotbep/core@0.2.24` confirmó este contrato exacto:

```ts
export declare interface InstanceStore {
    listInstances(): Promise<WorkflowInstance[]>;
    getInstance(instanceId: string): Promise<WorkflowInstance | null>;
    saveInstance(instance: WorkflowInstance): Promise<void>;
    deleteInstance(instanceId: string): Promise<void>;
}
```

El paquete declara `EngineInitConfig.storage?: InstanceStore`. El contrato no expone versión esperada, compare-and-swap, transacción por operación ni bloqueo por instancia.

La base de prueba dispone de nueve tablas en el esquema SQL `workflow`. Estas representan el proceso institucional de revisión (instancias de revisión, ciclos, revisiones, observaciones, respuestas, verificaciones y decisiones). No son un almacén genérico del objeto `WorkflowInstance`.

## Decisión

Mantener separados:

1. **Motor genérico:** instancias y estado interno de `@dotbep/core`.
2. **Dominio institucional:** tablas existentes del esquema `workflow`.
3. **Aplicación/API:** autenticación, autorización por proyecto, RACI, segregación de funciones, validación y auditoría.

El adaptador SQL, cuando se implemente, será la única pieza que traduzca el contrato público `InstanceStore` a persistencia SQL Server. No se expondrán directamente las operaciones del motor a clientes ni se permitirá que el motor sustituya las políticas institucionales.

No se reutilizará `workflow.InstanciaRevision` como tabla genérica ni se alterarán las nueve tablas existentes para almacenar el estado serializado del motor.

**Decisión de bloqueo:** no implementar un adaptador SQL productivo que pretenda garantizar concurrencia usando únicamente `rowversion` mientras el motor consuma el contrato actual. Primero debe ampliarse el contrato y el motor para transportar la versión leída hasta la escritura condicional, o demostrarse otra serialización distribuida que cubra la operación completa del motor. La propuesta concreta de contrato versionado, su modo de compatibilidad y los riesgos de efectos externos se desarrollan en [ADR-002 — Evolución del contrato de almacenamiento para concurrencia optimista](ADR-002-versioned-instance-store-contract.md). El adaptador simple puede servir únicamente para pruebas controladas de un solo proceso, nunca como solución productiva concurrente.

## Modelo de persistencia propuesto

Crear un área de persistencia independiente (nombre de esquema tentativo: `workflow_engine`) y una tabla de instancias con estos conceptos:

| Campo lógico | Propósito | Definición pendiente |
|---|---|---|
| Identificador de instancia | Clave estable que recibe `getInstance(id)` | Tipo y longitud exactos del contrato público |
| Payload JSON | Representación completa y reversible de `WorkflowInstance` | Validar serialización real y propiedades no JSON |
| Versión de formato | Permitir evolucionar el envelope persistido | Política de migración/versionado |
| Fecha de creación | Diagnóstico y retención | UTC |
| Fecha de actualización | Diagnóstico y retención | UTC |
| Token de concurrencia | Detectar escrituras obsoletas | Requiere cambio del contrato/motor o serialización distribuida equivalente |

La tabla no debe diseñarse ni migrarse hasta confirmar que el objeto completo puede serializarse y reconstruirse sin pérdida. No se presupone que los identificadores, estados, historial o contexto tengan una forma distinta de la demostrada por los tipos.

El JSON persistido deberá incluir un envelope versionado. La aplicación debe rechazar de forma controlada versiones desconocidas o payloads corruptos; nunca reemplazarlos por una instancia vacía.

## Hallazgo crítico: concurrencia

El contrato real de `InstanceStore` solo expone `saveInstance(instance)`. La inspección del JavaScript distribuido mostró que el motor realiza operaciones de lectura-modificación-escritura: obtiene la instancia con `getInstance`, modifica el objeto y posteriormente llama a `saveInstance`. Algunas rutas de automatización guardan estados intermedios y vuelven a guardar.

Un token SQL (`rowversion`) por sí solo no evita que dos procesos carguen la misma versión y el segundo sobrescriba el cambio del primero si el adaptador no conoce la versión que leyó el motor. El método `saveInstance` no recibe esa versión ni un identificador de operación.

Una exclusión mutua local tampoco protege frente a otros procesos. Un bloqueo SQL por sesión tampoco es suficiente si el adaptador no conoce con certeza el límite de toda la operación del motor y el motor puede realizar varios guardados intermedios.

La solución preferida es una evolución coordinada de `@dotbep/core` y su contrato de almacenamiento para que la versión obtenida al leer acompañe a la instancia durante toda la operación y se utilice en una escritura condicional. La escritura debe fallar explícitamente ante versión obsoleta; no debe convertirse silenciosamente en last-write-wins. El diseño concreto de esa extensión requiere modificar y probar el motor, no solo el adaptador.

## Hallazgos verificados: eventos, payloads y guards

La inspección estática de `dist/index.js` de `@dotbep/core@0.2.24` confirmó que la evaluación de una transición (`ue`) llama a `Fs` cuando la arista contiene `triggerEventId`. Si la función devuelve errores, la transición se rechaza con `INVALID_PAYLOAD` y se devuelve `payloadErrors`.

La validación implementada por `Fs` comprueba:

- Campos declarados como obligatorios: un valor `null` o `undefined` genera `missing`.
- Tipos declarados `string`, `number` y `boolean`, mediante `typeof`; el tipo incorrecto genera `wrong_type`.
- Patrón regex en campos de tipo string que declaran `validation`; un incumplimiento genera `invalid_format`.
- Claves recibidas que no estén declaradas en el payload del evento; generan `unknown_field`.

Limitaciones observadas en esa implementación:

- No se comprueba `options` ni se utiliza `validationMessage`.
- No se aplican reglas de rango o precisión numérica.
- Si la construcción o evaluación de una expresión regular lanza una excepción, el `catch` la ignora y no genera un error de validación.
- La validación solo se ejecuta en la ruta de transición cuando la arista contiene `triggerEventId`; no debe suponerse que cubre otros caminos de entrada.
- La declaración TypeScript `IncomingEvent.payload: Record<string, unknown>` no garantiza por sí sola que los valores sean serializables como JSON.

Los guards de los nodos de decisión delegan en `Cs` y `tt`. Los operadores observados son:

| Operador | Semántica observada |
|---|---|
| `exists` | Devuelve verdadero si el valor no es `null` ni `undefined`. |
| `eq` / `neq` | Comparación estricta de JavaScript (`===` / `!==`), sin coerción. |
| `gt` / `lt` | Comparación solo si ambos operandos son números. |
| `contains` | Busca subcadena cuando ambos valores son strings; para arrays utiliza `includes`. |
| Desconocido | Devuelve falso. |

**Riesgo observado en `contains`:** la expresión JavaScript permite entrar en la rama de arrays sin validar el tipo del valor buscado. En consecuencia, la comparación de elementos del array utiliza la semántica de `includes` y puede producir resultados distintos a los esperados si el payload y el valor configurado no tienen tipos compatibles.

Estos hallazgos describen el comportamiento del paquete inspeccionado, no sustituyen validaciones de dominio. La API deberá validar reglas adicionales, tipos y límites de negocio antes de invocar el motor. No se debe confiar en los guards como frontera de seguridad ni en la validación del motor como validación completa del contrato HTTP.

## Evidencia experimental de las fases 1–4

Se ejecutaron cuatro fases de pruebas en `packages/dotbep-compat-test`. Los resultados comunicados por la ejecución local fueron:

- **Fase 1 — serialización:** 13 pruebas totales aprobadas en la suite; 8 pruebas corresponden a `workflow-instance-serialization.test.ts`. Se comprobó el round-trip JSON de una instancia construida para la prueba que incluye las seis variantes del historial, las dos alternativas de `trackedAsset`, el orden y los campos opcionales. También se detectó que una propiedad con valor `undefined` desaparece en JSON y que `BigInt` y referencias circulares producen errores de serialización.
- **Fase 2 — recuperación entre procesos:** 15 pruebas totales aprobadas. `workflow-instance-durability.test.ts` escribe un envelope JSON versionado en un archivo y lo recupera desde un proceso Node.js independiente. Esto demuestra lectura entre procesos de un archivo de prueba, no persistencia SQL, reinicio de la aplicación productiva ni consistencia ante cortes abruptos.
- **Fase 3 — contrato de concurrencia:** 18 pruebas totales aprobadas. `workflow-instance-concurrency-contract.test.ts` implementa un `InMemoryVersionedStore` basado en `Map`, con versión esperada y rechazo de escritura obsoleta. La prueba comprueba el rechazo secuencial de una segunda escritura basada en una versión antigua. No demuestra escrituras simultáneas de múltiples procesos, control SQL mediante `rowversion` ni integración con las rutas internas de `@dotbep/core`.
- **Fase 4 — concurrencia del motor:** la prueba `workflow-instance-engine-concurrency.test.ts` ejecuta dos llamadas `emit()` concurrentes sobre una misma instancia, con dos eventos y dos aristas competidoras desde el mismo nodo. Ambas llamadas devuelven éxito y cada respuesta contiene su propia transición, pero el almacén compartido basado en `Map` conserva solo una de ellas: se reproduce una actualización perdida (*lost update*) en las rutas reales del motor. La prueba se parametriza en modo natural y con una barrera de lectura que obliga a ambas operaciones a capturar el mismo estado inicial antes de continuar. La variante sincronizada comprueba que se alcanzaron exactamente dos lecturas; el usuario comunicó dos casos aprobados y diez ejecuciones repetidas previas de la variante natural.
- **Verificación estática:** las ejecuciones comunicadas finalizaron con Vitest y TypeScript sin errores.

### Alcance y límites de la evidencia

Los cuatro archivos de pruebas se incorporaron a esta rama junto con el `package-lock.json`. Para las fases 1–3 se verificó la identidad de los cuatro archivos copiados desde `develop` mediante SHA-256. Tras incorporar la fase 4, el usuario ejecutó `npm test` y `npm run typecheck`: ocho suites y 20 tests finalizaron correctamente, y TypeScript devolvió código de salida 0. También se ejecutó `git diff --check` sin errores. La verificación comunicada corresponde al archivo local con la barrera de lectura; la copia remota se añadió posteriormente y no se ha ejecutado en este entorno.

Las pruebas de serialización utilizan una instancia construida para el test; no demuestran que todos los objetos generados por el motor real sean serializables ni que todos los valores admitidos por `Record<string, unknown>` puedan persistirse sin pérdida. En particular, JSON no conserva todos los valores posibles de JavaScript. Los resultados de estas pruebas no autorizan a aceptar silenciosamente valores no representables: la futura capa de persistencia deberá validar el payload y reportar errores de forma explícita.

La prueba de recuperación entre procesos utiliza un archivo temporal y un proceso Node.js hijo. No ejecuta el `Engine` contra un almacén durable, no termina y reinicia el servicio productivo, y no prueba SQL Server.

El prototipo versionado prueba una regla de contrato en memoria. No cambia el contrato publicado de `InstanceStore`, que continúa siendo `saveInstance(instance): Promise<void>`. Por ello, el motor actual no entrega al almacén la versión que obtuvo al leer la instancia. El prototipo no resuelve por sí mismo la concurrencia de las operaciones reales del motor.

La fase 4 sí ejecuta el motor real `@dotbep/core@0.2.24` con un adaptador de prueba `Map` y demuestra que dos operaciones concurrentes pueden terminar correctamente para sus llamadores mientras una de las transiciones se pierde en el estado persistido. La barrera hace determinista el punto de lectura: captura la copia de la instancia antes de esperar y libera ambas operaciones cuando se completan dos lecturas. Esto reproduce la carrera de lectura-modificación-escritura del motor, pero solo dentro de un proceso Node.js y un almacén en memoria. No demuestra el comportamiento de SQL Server, concurrencia entre procesos, coordinación distribuida, bloqueo transaccional ni una solución CAS.

**Prototipo adicional de contrato:** `workflow-instance-cas-contract.test.ts` contiene cuatro pruebas de un contrato compare-and-swap en memoria: dos escritores concurrentes con el mismo token, rechazo del escritor obsoleto, avance del token, inserción exclusiva y eliminación condicional. Este prototipo acompaña a ADR-002 y no debe confundirse con integración del motor. Su ejecución local queda pendiente de validación en esta rama.

**Conclusión:** las fases 1–4 reducen incertidumbre sobre la representación JSON de una instancia de prueba, la recuperación de un archivo entre procesos, el contrato versionado esperado y la pérdida de actualizaciones en dos operaciones concurrentes del motor real usando un adaptador `Map`. El prototipo CAS añade una especificación ejecutable del comportamiento esperado, pero no demuestra integración con `@dotbep/core`, persistencia SQL ni concurrencia distribuida. No satisfacen las pruebas de aceptación de persistencia SQL, seguridad ni operación productiva. El bloqueo arquitectónico de concurrencia permanece vigente.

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
- Aplicar en la API validaciones complementarias para reglas no cubiertas por `Fs` y `tt`, incluyendo restricciones de negocio y validación estricta de los datos recibidos.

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
6. Concurrencia: dos procesos actualizando la misma instancia; ningún cambio se pierde silenciosamente y los conflictos se informan al motor/servicio.
7. Seguridad: usuario sin permiso no provoca escritura ni transición.
8. RACI: probar permisos y denegaciones con `skipRaci` desactivado.
9. Integridad: comprobar que no se altera ninguna de las nueve tablas institucionales por las operaciones genéricas del store.
10. Recuperación: verificar historial, estado y contexto después de reinicio.
11. Payload: probar campos obligatorios, tipos, claves desconocidas, regex válido/inválido, regex malformado, `options` y valores límite.
12. Guards: probar cada operador con valores compatibles e incompatibles, valores nulos y tipos inesperados.

## Secuencia de implementación

1. Inspeccionar las declaraciones `.d.ts` de `InstanceStore` y `WorkflowInstance` de la versión instalada.
2. **Completado:** confirmar el contrato exacto de `InstanceStore` en `@dotbep/core@0.2.24`; no incluye mecanismo de concurrencia.
3. **Completado parcialmente:** inspeccionar rutas internas de lectura, escritura, validación de payload y evaluación de guards. Las fases experimentales 1–4 comprobaron el round-trip JSON de una instancia construida para pruebas, la recuperación de un archivo desde otro proceso Node.js, un prototipo en memoria de rechazo de versiones obsoletas y una pérdida de actualización reproducible en dos operaciones concurrentes del motor con un almacén `Map`. Siguen pendientes la serialización de instancias reales generadas por el motor, la persistencia SQL y la concurrencia entre procesos.
4. Diseñar y validar una extensión coordinada del contrato y del motor para concurrencia optimista, o justificar una serialización distribuida que abarque toda la operación. La propuesta de contrato y sus pruebas de prototipo se documentan en [ADR-002](ADR-002-versioned-instance-store-contract.md); su aceptación e integración siguen pendientes.
5. Aprobar el modelo SQL y recién entonces preparar una migración versionada.
6. Implementar el adaptador y pruebas unitarias.
7. Implementar pruebas de integración contra una base TEST aislada.
8. Integrar API, RACI y auditoría.
9. Revisar seguridad y operación antes de cualquier despliegue.

## Consecuencias

- Se evita acoplar el motor genérico al modelo institucional de revisiones.
- La persistencia puede evolucionar sin cambiar las tablas de negocio.
- La integración productiva queda bloqueada hasta resolver el contrato de concurrencia y comprobar la serialización de instancias reales generadas por el motor.
- Las fases experimentales 1–4 aportan evidencia limitada sobre JSON, recuperación de archivos entre procesos, un contrato de concurrencia en memoria y una carrera de lectura-modificación-escritura reproducida en el motor con un adaptador `Map`; no equivalen a persistencia SQL ni a concurrencia distribuida.
- La validación interna de eventos y guards está caracterizada, pero no sustituye la validación de dominio ni la autorización de la API.
- Esta ADR no crea tablas, no modifica SQL y no declara que exista una implementación funcional.
