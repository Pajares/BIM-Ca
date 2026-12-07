/*
  dotBEP-PE - SQL Server 2025
  011_m010_portable_phase_management.sql

  M010 follow-up migration.
  TARGET: dotBEP_PE_M005_TEST ONLY.

  Changes:
  - Removes the database-name guard from the stored procedure.
  - Keeps the external-transaction guard.
  - Enforces sequential ordinary transitions using FaseInversion.Orden.
  - Allows NULL -> any active phase as an initial assignment; API authorization
    and documentary evidence remain mandatory and are NOT implemented here.
  - Rejects oversized history text explicitly before changing the investment.
  - Preserves atomic update + history insertion and rowversion concurrency.

  The ALTER PROCEDURE statement is the only schema change and is atomic.
  No user-managed transaction is held across GO batch separators.
  This script does not modify table definitions, data, catalog rows, indexes,
  constraints, permissions, or any environment other than TEST.
*/
USE [dotBEP_PE_M005_TEST];
GO

SET NOCOUNT ON;
SET XACT_ABORT ON;

IF DB_NAME() <> N'dotBEP_PE_M005_TEST'
    THROW 51400, N'Migracion cancelada: la base de datos no es TEST.', 1;

IF OBJECT_ID(N'proyectos.Inversion', N'U') IS NULL
   OR OBJECT_ID(N'proyectos.FaseInversion', N'U') IS NULL
   OR OBJECT_ID(N'proyectos.HistorialFase', N'U') IS NULL
   OR OBJECT_ID(N'proyectos.CambiarFaseInversion', N'P') IS NULL
    THROW 51401, N'Migracion cancelada: faltan objetos M010 requeridos.', 1;

IF ISNULL(COL_LENGTH(N'proyectos.HistorialFase', N'UsuarioExternoId'), -1) <> 300
   OR ISNULL(COL_LENGTH(N'proyectos.HistorialFase', N'ReferenciaExterna'), -1) <> 1000
   OR ISNULL(COL_LENGTH(N'proyectos.HistorialFase', N'Observacion'), -1) <> 2000
    THROW 51402, N'Migracion cancelada: las longitudes fisicas de HistorialFase no coinciden con la linea base verificada.', 1;

IF COL_LENGTH(N'proyectos.Inversion', N'FaseInversionId') IS NULL
   OR COL_LENGTH(N'proyectos.Inversion', N'VersionFila') IS NULL
    THROW 51403, N'Migracion cancelada: faltan FaseInversionId o VersionFila.', 1;

IF NOT EXISTS
(
    SELECT 1
    FROM sys.foreign_keys
    WHERE name = N'FK_Inversion_FaseInversion'
      AND parent_object_id = OBJECT_ID(N'proyectos.Inversion')
      AND is_disabled = 0
      AND is_not_trusted = 0
)
    THROW 51404, N'Migracion cancelada: FK_Inversion_FaseInversion no esta habilitada y confiable.', 1;

IF NOT EXISTS (SELECT 1 FROM proyectos.FaseInversion WHERE Activo = 1)
    THROW 51405, N'Migracion cancelada: no hay fases activas.', 1;

PRINT N'Prevalidacion correcta. Se aplicara la definicion portable del procedimiento.';
GO

ALTER PROCEDURE proyectos.CambiarFaseInversion
    @InversionId UNIQUEIDENTIFIER,
    @FaseDestinoId INT,
    @VersionFilaEsperada BINARY(8),
    @UsuarioExternoId NVARCHAR(MAX) = NULL,
    @ReferenciaExterna NVARCHAR(MAX) = NULL,
    @Observacion NVARCHAR(MAX) = NULL
AS
BEGIN
    SET NOCOUNT ON;
    SET XACT_ABORT ON;

    IF @@TRANCOUNT <> 0
        THROW 51121, N'El procedimiento no admite una transaccion externa.', 1;

    IF @InversionId IS NULL
       OR @FaseDestinoId IS NULL
       OR @VersionFilaEsperada IS NULL
        THROW 51122, N'Los parametros obligatorios no pueden ser NULL.', 1;

    /*
      DATALENGTH mide bytes y cuenta tambien espacios finales.
      Limites fisicos verificados:
        UsuarioExternoId: NVARCHAR(150)  = 300 bytes
        ReferenciaExterna: NVARCHAR(500) = 1000 bytes
        Observacion: NVARCHAR(1000)      = 2000 bytes
      Los parametros MAX evitan truncamiento por el ancho de la firma.
    */
    IF (@UsuarioExternoId IS NOT NULL AND DATALENGTH(@UsuarioExternoId) > 300)
       OR (@ReferenciaExterna IS NOT NULL AND DATALENGTH(@ReferenciaExterna) > 1000)
       OR (@Observacion IS NOT NULL AND DATALENGTH(@Observacion) > 2000)
        THROW 51128, N'Uno o mas textos exceden la capacidad de HistorialFase.', 1;

    DECLARE @Cambio TABLE
    (
        FaseAnteriorId INT NULL,
        FaseNuevaId INT NOT NULL,
        NuevaVersionFila BINARY(8) NOT NULL
    );

    DECLARE @Historial TABLE
    (
        HistorialFaseId UNIQUEIDENTIFIER NOT NULL
    );

    DECLARE @FaseActualId INT = NULL;
    DECLARE @VersionActual BINARY(8) = NULL;
    DECLARE @OrdenActual INT = NULL;
    DECLARE @OrdenDestino INT = NULL;

    BEGIN TRY
        BEGIN TRANSACTION;

        -- Bloquea la inversion para leer y validar la fase sin carrera.
        SELECT
            @FaseActualId = i.FaseInversionId,
            @VersionActual = i.VersionFila
        FROM proyectos.Inversion AS i WITH (UPDLOCK, HOLDLOCK)
        WHERE i.InversionId = @InversionId;

        IF @VersionActual IS NULL
            THROW 51124, N'La inversion no existe.', 1;

        IF @VersionActual <> @VersionFilaEsperada
            THROW 51125, N'Conflicto de concurrencia: la inversion fue modificada.', 1;

        IF @FaseActualId = @FaseDestinoId
            THROW 51126, N'La fase destino coincide con la fase actual.', 1;

        SELECT @OrdenDestino = CONVERT(INT, f.Orden)
        FROM proyectos.FaseInversion AS f WITH (UPDLOCK, HOLDLOCK)
        WHERE f.FaseInversionId = @FaseDestinoId
          AND f.Activo = 1;

        IF @OrdenDestino IS NULL
            THROW 51123, N'La fase destino no existe o esta inactiva.', 1;

        /*
          Politica ordinaria:
          - NULL -> fase activa: asignacion inicial (cualquier orden).
          - fase N -> fase N+1: avance secuencial.
          - saltos y retrocesos: rechazados.
          La API debe autorizar la asignacion inicial y comprobar evidencia.
        */
        IF @FaseActualId IS NOT NULL
        BEGIN
            SELECT @OrdenActual = CONVERT(INT, f.Orden)
            FROM proyectos.FaseInversion AS f WITH (UPDLOCK, HOLDLOCK)
            WHERE f.FaseInversionId = @FaseActualId;

            IF @OrdenActual IS NULL
                THROW 51411, N'La fase actual de la inversion no existe en el catalogo.', 1;

            IF @OrdenDestino <> @OrdenActual + 1
                THROW 51127, N'Transicion no permitida: el flujo ordinario exige avanzar exactamente una fase.', 1;
        END;

        UPDATE proyectos.Inversion
        SET
            FaseInversionId = @FaseDestinoId,
            FechaModificacion = SYSUTCDATETIME()
        OUTPUT
            deleted.FaseInversionId,
            inserted.FaseInversionId,
            inserted.VersionFila
        INTO @Cambio
        (
            FaseAnteriorId,
            FaseNuevaId,
            NuevaVersionFila
        )
        WHERE InversionId = @InversionId
          AND VersionFila = @VersionFilaEsperada;

        IF NOT EXISTS (SELECT 1 FROM @Cambio)
            THROW 51125, N'Conflicto de concurrencia: la inversion fue modificada.', 1;

        INSERT INTO proyectos.HistorialFase
        (
            InversionId,
            FaseAnteriorId,
            FaseNuevaId,
            UsuarioExternoId,
            ReferenciaExterna,
            Observacion
        )
        OUTPUT INSERTED.HistorialFaseId
        INTO @Historial (HistorialFaseId)
        SELECT
            @InversionId,
            FaseAnteriorId,
            FaseNuevaId,
            @UsuarioExternoId,
            @ReferenciaExterna,
            @Observacion
        FROM @Cambio;

        COMMIT TRANSACTION;

        SELECT
            @InversionId AS InversionId,
            C.FaseAnteriorId,
            C.FaseNuevaId,
            H.HistorialFaseId,
            C.NuevaVersionFila
        FROM @Cambio AS C
        CROSS JOIN @Historial AS H;
    END TRY
    BEGIN CATCH
        IF XACT_STATE() <> 0
            ROLLBACK TRANSACTION;

        THROW;
    END CATCH;
END;
GO

-- Verificacion posterior de la definicion instalada.
IF OBJECT_ID(N'proyectos.CambiarFaseInversion', N'P') IS NULL
    THROW 51420, N'Verificacion fallida: no existe el procedimiento.', 1;

IF OBJECT_DEFINITION(OBJECT_ID(N'proyectos.CambiarFaseInversion')) LIKE N'%dotBEP_PE_M005_TEST%'
    THROW 51421, N'Verificacion fallida: el procedimiento aun contiene una dependencia fija de TEST.', 1;

IF OBJECT_DEFINITION(OBJECT_ID(N'proyectos.CambiarFaseInversion')) NOT LIKE N'%51127%'
    THROW 51422, N'Verificacion fallida: no se encuentra el rechazo de transicion no secuencial.', 1;

IF OBJECT_DEFINITION(OBJECT_ID(N'proyectos.CambiarFaseInversion')) NOT LIKE N'%51128%'
    THROW 51423, N'Verificacion fallida: no se encuentra la validacion de longitudes.', 1;

GO

PRINT N'Migracion 011 aplicada correctamente en dotBEP_PE_M005_TEST.';
PRINT N'Pendiente: ejecutar pruebas M010.11 antes de considerar cualquier promocion.';
GO
