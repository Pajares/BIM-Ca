/*
  dotBEP-PE - Diagnostico de reconciliacion M010
  Archivo: database/sql/diagnostics/010_m010_schema_reconciliation.sql

  OBJETIVO:
  Capturar metadatos reales de TEST para comparar el esquema desplegado
  con los scripts SQL versionados antes de preparar una migracion portable.

  SEGURIDAD:
  - SOLO LECTURA.
  - No crea, altera ni elimina objetos.
  - No inserta, actualiza ni elimina datos.
  - No cambia configuracion de la base.
  - Solo permite ejecutarse en dotBEP_PE_M005_TEST.
*/

USE dotBEP_PE_M005_TEST;
GO

SET NOCOUNT ON;

IF DB_NAME() <> N'dotBEP_PE_M005_TEST'
BEGIN
    ;THROW 51300, N'Base de datos incorrecta. Diagnostico cancelado.', 1;
END;

PRINT N'=== M010 SCHEMA RECONCILIATION: SOLO LECTURA ===';

-- 1. Identidad y propiedades de la base.
SELECT
    DB_NAME() AS BaseDatos,
    d.state_desc AS Estado,
    d.compatibility_level AS NivelCompatibilidad,
    d.recovery_model_desc AS ModeloRecuperacion,
    d.is_read_only AS SoloLectura,
    d.is_auto_close_on AS AutoClose,
    d.is_auto_shrink_on AS AutoShrink
FROM sys.databases AS d
WHERE d.database_id = DB_ID();

-- 2. Existencia y tipo de objetos relevantes.
SELECT
    s.name AS Esquema,
    o.name AS Objeto,
    o.type_desc AS Tipo,
    o.create_date AS FechaCreacion,
    o.modify_date AS FechaModificacion,
    OBJECTPROPERTYEX(o.object_id, N'IsEncrypted') AS EstaEncriptado
FROM sys.objects AS o
INNER JOIN sys.schemas AS s
    ON s.schema_id = o.schema_id
WHERE
    (s.name = N'proyectos' AND o.name IN
        (N'Inversion', N'FaseInversion', N'HistorialFase', N'CambiarFaseInversion'))
ORDER BY o.type_desc, o.name;

-- 3. Columnas fisicas de las tres tablas.
SELECT
    s.name AS Esquema,
    t.name AS Tabla,
    c.column_id AS OrdenColumna,
    c.name AS Columna,
    ty.name AS TipoDato,
    c.max_length AS LongitudBytes,
    c.precision AS Precision,
    c.scale AS Escala,
    c.is_nullable AS PermiteNull,
    c.is_identity AS EsIdentity,
    c.is_computed AS EsCalculada,
    dc.definition AS DefaultDefinition,
    cc.definition AS ComputedDefinition
FROM sys.tables AS t
INNER JOIN sys.schemas AS s
    ON s.schema_id = t.schema_id
INNER JOIN sys.columns AS c
    ON c.object_id = t.object_id
INNER JOIN sys.types AS ty
    ON ty.user_type_id = c.user_type_id
LEFT JOIN sys.default_constraints AS dc
    ON dc.object_id = c.default_object_id
LEFT JOIN sys.computed_columns AS cc
    ON cc.object_id = c.object_id
   AND cc.column_id = c.column_id
WHERE s.name = N'proyectos'
  AND t.name IN (N'Inversion', N'FaseInversion', N'HistorialFase')
ORDER BY t.name, c.column_id;

-- 4. Claves primarias, unicas y restricciones CHECK.
SELECT
    s.name AS Esquema,
    t.name AS Tabla,
    kc.name AS Restriccion,
    kc.type_desc AS Tipo,
    i.name AS Indice,
    i.is_unique AS EsUnico,
    i.is_primary_key AS EsPK
FROM sys.key_constraints AS kc
INNER JOIN sys.tables AS t
    ON t.object_id = kc.parent_object_id
INNER JOIN sys.schemas AS s
    ON s.schema_id = t.schema_id
LEFT JOIN sys.indexes AS i
    ON i.object_id = kc.parent_object_id
   AND i.index_id = kc.unique_index_id
WHERE s.name = N'proyectos'
  AND t.name IN (N'Inversion', N'FaseInversion', N'HistorialFase')
UNION ALL
SELECT
    s.name,
    t.name,
    chk.name,
    N'CHECK',
    NULL,
    NULL,
    NULL
FROM sys.check_constraints AS chk
INNER JOIN sys.tables AS t
    ON t.object_id = chk.parent_object_id
INNER JOIN sys.schemas AS s
    ON s.schema_id = t.schema_id
WHERE s.name = N'proyectos'
  AND t.name IN (N'Inversion', N'FaseInversion', N'HistorialFase')
ORDER BY Tabla, Tipo, Restriccion;

-- 5. Claves foraneas y estado de confianza.
SELECT
    ps.name AS EsquemaOrigen,
    pt.name AS TablaOrigen,
    fk.name AS ClaveForanea,
    pc.name AS ColumnaOrigen,
    rs.name AS EsquemaDestino,
    rt.name AS TablaDestino,
    rc.name AS ColumnaDestino,
    fkc.constraint_column_id AS OrdenColumna,
    fk.is_disabled AS Deshabilitada,
    fk.is_not_trusted AS NoConfiable,
    fk.delete_referential_action_desc AS AccionDelete,
    fk.update_referential_action_desc AS AccionUpdate
FROM sys.foreign_keys AS fk
INNER JOIN sys.foreign_key_columns AS fkc
    ON fkc.constraint_object_id = fk.object_id
INNER JOIN sys.tables AS pt
    ON pt.object_id = fk.parent_object_id
INNER JOIN sys.schemas AS ps
    ON ps.schema_id = pt.schema_id
INNER JOIN sys.columns AS pc
    ON pc.object_id = pt.object_id
   AND pc.column_id = fkc.parent_column_id
INNER JOIN sys.tables AS rt
    ON rt.object_id = fk.referenced_object_id
INNER JOIN sys.schemas AS rs
    ON rs.schema_id = rt.schema_id
INNER JOIN sys.columns AS rc
    ON rc.object_id = rt.object_id
   AND rc.column_id = fkc.referenced_column_id
WHERE
    (ps.name = N'proyectos' AND pt.name IN
        (N'Inversion', N'FaseInversion', N'HistorialFase'))
    OR
    (rs.name = N'proyectos' AND rt.name IN
        (N'Inversion', N'FaseInversion', N'HistorialFase'))
ORDER BY ps.name, pt.name, fk.name, fkc.constraint_column_id;

-- 6. Indices fisicos.
SELECT
    s.name AS Esquema,
    t.name AS Tabla,
    i.name AS Indice,
    i.type_desc AS TipoIndice,
    i.is_unique AS EsUnico,
    i.is_primary_key AS EsPK,
    i.is_unique_constraint AS EsRestriccionUnica,
    i.is_disabled AS Deshabilitado,
    i.has_filter AS TieneFiltro,
    i.filter_definition AS Filtro,
    ic.key_ordinal AS OrdenClave,
    ic.is_included_column AS EsIncluida,
    c.name AS Columna
FROM sys.indexes AS i
INNER JOIN sys.tables AS t
    ON t.object_id = i.object_id
INNER JOIN sys.schemas AS s
    ON s.schema_id = t.schema_id
LEFT JOIN sys.index_columns AS ic
    ON ic.object_id = i.object_id
   AND ic.index_id = i.index_id
LEFT JOIN sys.columns AS c
    ON c.object_id = ic.object_id
   AND c.column_id = ic.column_id
WHERE s.name = N'proyectos'
  AND t.name IN (N'Inversion', N'FaseInversion', N'HistorialFase')
  AND i.index_id > 0
ORDER BY t.name, i.name, ic.key_ordinal, ic.index_column_id;

-- 7. Parametros y definicion exacta del procedimiento.
SELECT
    p.parameter_id AS OrdenParametro,
    p.name AS Parametro,
    TYPE_NAME(p.user_type_id) AS TipoDato,
    p.max_length AS LongitudBytes,
    p.precision AS Precision,
    p.scale AS Escala,
    p.is_output AS EsOutput,
    p.has_default_value AS TieneDefault,
    p.default_value AS DefaultValue
FROM sys.parameters AS p
WHERE p.object_id = OBJECT_ID(N'proyectos.CambiarFaseInversion')
ORDER BY p.parameter_id;

SELECT
    OBJECT_DEFINITION(OBJECT_ID(N'proyectos.CambiarFaseInversion'))
        AS DefinicionCambiarFaseInversion;

-- 8. Conteos de datos, solo para comprobar el estado actual sin exponer datos.
SELECT
    (SELECT COUNT_BIG(*) FROM proyectos.Inversion) AS TotalInversiones,
    (SELECT COUNT_BIG(*) FROM proyectos.Entidad) AS TotalEntidades,
    (SELECT COUNT_BIG(*) FROM proyectos.FaseInversion) AS TotalFases,
    (SELECT COUNT_BIG(*) FROM proyectos.HistorialFase) AS TotalHistorialFases;

PRINT N'=== FIN DEL DIAGNOSTICO. NO SE MODIFICARON DATOS NI OBJETOS ===';
GO
