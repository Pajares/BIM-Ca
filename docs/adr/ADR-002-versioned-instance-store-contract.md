# ADR-002 — Evolución del contrato de almacenamiento para concurrencia optimista

**Estado:** propuesta técnica; pendiente de revisión y aceptación
**Fecha:** 2026-12-07
**Rama:** `feature/workflow-instance-store-design`
**Relacionado:** ADR-001 — Persistencia del motor de workflows
**Versión inspeccionada:** `@dotbep/core@0.2.24`

## Contexto y problema demostrado

El contrato publicado de `InstanceStore` en `@dotbep/core@0.2.24` ofrece `listInstances`, `getInstance`, `saveInstance` y `deleteInstance`. La escritura no recibe una versión leída, un ETag ni otro token de concurrencia.

La prueba `workflow-instance-engine-concurrency.test.ts` ejecuta dos operaciones `emit()` simultáneas sobre la misma instancia. Ambas operaciones leen el estado inicial, ambas responden con éxito y ambas devuelven su propia transición; sin embargo, el almacén `Map` termina conservando solo una de las transiciones. Esto demuestra una actualización perdida dentro del motor con el adaptador de prueba, no un comportamiento específico de SQL Server.

Un `rowversion` en SQL Server no basta si el motor no entrega a la escritura el token que recibió durante la lectura. La comprobación y actualización deben ser una única operación atómica y el conflicto debe regresar al motor.

## Objetivo

Impedir que una escritura basada en una versión obsoleta sobrescriba silenciosamente una versión más reciente. El motor debe conocer y transportar el token de concurrencia durante cada operación que modifique una instancia.

La propuesta separa:
- **Estado de dominio:** `WorkflowInstance`, sin añadirle campos de persistencia.
- **Token de almacenamiento:** valor opaco administrado por el adaptador y el motor.
- **Conflicto:** resultado tipado que indica que la versión leída dejó de ser vigente.
- **Efectos externos:** operaciones que requieren idempotencia o coordinación adicional.

## Contrato candidato

Se propone añadir un contrato versionado, sin afirmar que exista hoy en `@dotbep/core`:

```ts
export type InstanceVersion = string;

export interface VersionedWorkflowInstance {
  instance: WorkflowInstance;
  version: InstanceVersion;
}

export interface VersionedInstanceStore extends InstanceStore {
  getVersionedInstance(
    instanceId: string
  ): Promise<VersionedWorkflowInstance | null>;

  saveVersionedInstance(
    instance: WorkflowInstance,
    expectedVersion: InstanceVersion | null
  ): Promise<InstanceVersion>;

  deleteVersionedInstance(
    instanceId: string,
    expectedVersion: InstanceVersion
  ): Promise<void>;
}
```

### Semántica normativa

1. El token es opaco: el motor no interpreta, incrementa ni fabrica versiones.
2. `getVersionedInstance` devuelve una copia semántica de la instancia y el token asociado a la misma lectura.
3. `saveVersionedInstance(instance, null)` significa inserción exclusiva. Debe fallar si el identificador ya existe.
4. `saveVersionedInstance(instance, token)` solo actualiza si el token sigue siendo el actual.
5. Una escritura exitosa devuelve el nuevo token; todas las escrituras posteriores de la misma operación deben usar el token más reciente.
6. Un token obsoleto, instancia inexistente o conflicto de inserción produce un error tipado y no modifica el registro.
7. `deleteVersionedInstance` también exige el token actual para evitar eliminar una instancia que otro actor acaba de modificar.
8. El token no se agrega a `WorkflowInstance`, al historial funcional ni al JSON de dominio.

El nombre y la forma definitivos del contrato quedan sujetos a la revisión del equipo que mantiene `@dotbep/core`. Esta propuesta no modifica las declaraciones distribuidas de la versión 0.2.24.

## Integración requerida en el motor

Añadir métodos al adaptador sin cambiar el motor no resuelve el problema. La evolución debe cubrir todas las rutas internas que leen y guardan instancias.

El motor deberá:

- Obtener instancia y token en una misma lectura.
- Mantener el token en un contexto interno de operación, separado del objeto `WorkflowInstance`.
- Usar el token esperado en cada escritura, incluida la creación y las escrituras intermedias.
- Sustituir el token del contexto por el token devuelto tras cada escritura exitosa.
- Aplicar el mismo control en emisión de eventos, cancelación, automatizaciones, reintentos, reversiones y cualquier otro camino mutador.
- Propagar un conflicto tipado a la API/servicio de aplicación, sin convertirlo en éxito ni sobrescribir con last-write-wins.
- No reintentar automáticamente una operación completa sin una política explícita de idempotencia y reevaluación de reglas.

### Modo de compatibilidad

El motor no debe degradar silenciosamente a last-write-wins cuando se requiere concurrencia segura.

Se propone distinguir explícitamente:
- **Modo versionado requerido:** la inicialización falla si el almacén no implementa la capacidad versionada.
- **Modo legado de escritor único:** permite el contrato actual solo para pruebas o despliegues que garanticen un único escritor. Debe ser una elección explícita y no utilizarse como modo productivo multiinstancia.

La política de valor predeterminado y la estrategia de versionado semántico deben definirse con los mantenedores de `@dotbep/core`. No se asume que este modo exista en la versión actual.

## Semántica de conflictos y API

El motor debe distinguir al menos:
- Conflicto de versión: la instancia cambió después de la lectura.
- Instancia inexistente: no existe al intentar actualizar o eliminar.
- Conflicto de creación: el identificador ya existe.

La capa HTTP podrá traducir un conflicto de versión a `409 Conflict`, con un código de error estable, sin exponer tokens internos ni datos de otros actores. La respuesta debe permitir al cliente recargar el estado y decidir una nueva acción. No se debe repetir automáticamente una decisión humana, evento o transición sobre un estado diferente.

## Efectos, automatizaciones y atomicidad

CAS evita que una escritura obsoleta sobrescriba el estado más reciente, pero no convierte por sí solo toda una operación de workflow en una transacción indivisible.

Una operación puede ejecutar automatizaciones o efectos externos entre escrituras. Si un efecto externo se ejecuta y una escritura posterior encuentra conflicto, reintentar la operación puede duplicar ese efecto.

Antes de producción, el motor deberá definir:
- Claves de idempotencia estables para efectos y automatizaciones reintentables.
- Registro durable de intención/resultado de efectos, o patrón outbox/inbox cuando corresponda.
- Comportamiento de recuperación cuando el conflicto ocurre después de un efecto externo.
- Qué pasos son reentrantes y cuáles requieren intervención.
- Orden de persistencia y ejecución de efectos, sin asumir transacciones SQL que abarquen servicios externos.

Si el motor no puede garantizar la consistencia de los efectos con CAS por escritura, deberá evaluarse una primitiva de operación que cubra todo el ciclo de modificación o una serialización distribuida explícita. Un mutex local no es suficiente entre procesos.

## Mapeo SQL Server futuro

Para una tabla aislada del esquema propuesto en ADR-001, SQL Server puede implementar el token mediante `rowversion`:

- Lectura: obtener payload y `rowversion` en la misma consulta.
- Actualización: `UPDATE ... WHERE InstanceId = @id AND RowVersion = @expected`, devolviendo el nuevo token.
- Inserción: `INSERT` exclusivo; conflicto de clave si ya existe.
- Eliminación: `DELETE ... WHERE InstanceId = @id AND RowVersion = @expected`.

La comprobación y mutación deben ocurrir en una única sentencia atómica. Cero filas afectadas debe traducirse a conflicto o inexistencia según la operación, sin reintento silencioso. El token binario se transportará como valor opaco, por ejemplo Base64 o hexadecimal, sin convertirlo a contador de negocio.

Este mapeo es conceptual. No se crea tabla, no se define DDL y no se autoriza una migración con esta ADR.

## Pruebas de compatibilidad incluidas

`workflow-instance-cas-contract.test.ts` es un prototipo en memoria del contrato propuesto. Sus pruebas cubren:

1. Dos escritores que leen el mismo token: solo uno puede guardar.
2. El escritor obsoleto recibe un conflicto tipado y no reemplaza el estado ganador.
3. Una escritura posterior puede continuar usando el token nuevo.
4. Un token nulo permite inserción exclusiva y rechaza duplicados.
5. La eliminación exige el token vigente.

Estas pruebas verifican la semántica del prototipo, no la integración del motor. El almacén de prueba es un `Map`; no prueba SQL Server, procesos independientes ni el contrato actual de `@dotbep/core@0.2.24`.

## Plan de validación antes de implementar SQL

1. Revisar y acordar el contrato con los mantenedores de `@dotbep/core`.
2. Implementar la extensión en una versión de prueba/fork del motor y actualizar tipos.
3. Añadir pruebas de compatibilidad que ejecuten dos instancias independientes del motor contra el mismo almacén versionado.
4. Cubrir todas las rutas mutadoras: creación, emisión, automatización, efectos, cancelación, reintento, reversión y eliminación.
5. Verificar que el segundo escritor obtiene un conflicto y que el estado/historial no pierde transiciones.
6. Probar efectos externos con idempotencia y recuperación ante conflicto posterior al efecto.
7. Ejecutar pruebas de estrés y de reinicio de proceso.
8. Solo tras aprobar lo anterior, diseñar la tabla y el adaptador SQL en una base TEST aislada.

## Mapa de integración del motor

El inventario de rutas mutadoras y el bloqueo para integrar el token en el motor se documentan en [ADR-003 — Mapa de integración de concurrencia optimista en el motor dotBEP](./ADR-003-workflow-engine-cas-integration-map.md). ADR-003 inspecciona los puntos de lectura/escritura de `@dotbep/core@0.2.24` y establece por qué el adaptador actual no puede proporcionar CAS sin cambios en el motor.

## Riesgos y decisiones pendientes

- El contrato propuesto puede requerir una versión mayor de `@dotbep/core` si se modifican métodos existentes.
- Añadir métodos opcionales mantiene compatibilidad estructural, pero el motor debe exigir explícitamente el modo versionado cuando corresponda.
- CAS por escritura no garantiza atomicidad de una operación con múltiples escrituras y efectos externos.
- Los errores de conflicto deben propagarse por todas las rutas públicas del motor de forma consistente.
- El motor podría tener rutas internas que no fueron cubiertas por la inspección estática; deben localizarse y probarse antes de cerrar el diseño.
- Se debe acordar la política de compatibilidad para adaptadores actuales como `MemoryStorage`.

## Consecuencias

- Se define un contrato verificable para evitar last-write-wins.
- Se mantiene `WorkflowInstance` libre de detalles del almacenamiento.
- Se explicita que el motor, no solo el adaptador SQL, debe participar en la concurrencia optimista.
- Se mantiene bloqueada la persistencia productiva hasta validar integración, efectos, procesos concurrentes y seguridad.

**Estado final:** propuesta de diseño y prototipo de contrato. No es implementación, no modifica `@dotbep/core`, no crea objetos SQL y no autoriza despliegue productivo.
