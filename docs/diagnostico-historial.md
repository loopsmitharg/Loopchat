# Historial de chats: diagnóstico y corrección (2026-12-24)

Estado: **opción B implementada en la rama `claude/loopchat-historial`, sin desplegar**. Sin verificar en producción: no se sabe qué versión corre (ver "Auditoría"). Hecho con datos ficticios y el simulador de contrato de Chatwoot, contrastado con el código de Chatwoot v4.19.0. No se accedió a producción.

## Qué cambió (opción B)

- **"Ver mensajes anteriores"** en el chat. Trae páginas hacia atrás y, al agotar la conversación, sigue con las previas, de la más reciente a la más vieja.
- Cada conversación previa es un **bloque aparte con fecha y estado**, de solo lectura: verla no la reabre, no la marca como leída ni cambia su estado.
- Solo conversaciones del **mismo contacto, empresa y canal**. Si el número se eliminó de Loopchat, se usa la bandeja de Chatwoot; sin ninguno de los dos datos no se ofrece nada.
- **Permiso por conversación:** cada pedido valida `conversation:read` y la empresa de esa conversación. Hoy ese permiso vale para toda la empresa; Loopchat no tiene restricciones de lectura por chat individual.
- **Causa 3:** el cursor usa la página cruda de Chatwoot; si está llena de avisos internos, sigue leyendo (hasta 5 páginas por pedido).
- **Causa 4:** un envío sin id de Chatwoot aparece solo en la página que cubre su hora.
- **Causa 5:** "Cargar más" pide una lista más larga en lugar de cortar por hora; tampoco se saltean chats que cambian de lugar entre pedidos.
- Si llegan más mensajes de los que entran en una página entre dos lecturas, se descarta lo cargado y se vuelve a pedir: nunca se muestra un hueco.

Sin migración, sin cambios en Chatwoot ni en la retención. Para volver atrás alcanza con desplegar la versión anterior.

Lo que sigue es el diagnóstico original (describe el comportamiento **anterior** a la corrección).

## Conclusión

**Los mensajes dejan de mostrarse; en la prueba no se borra ninguno.** Loopchat pide a Chatwoot los últimos 20 y la pantalla nunca pide los anteriores. Es así desde la primera versión (`ecbf4e2`), no una regresión.

Si en producción además falta algo en Chatwoot solo lo puede decir la auditoría (abajo).

## Recorrido de una conversación de 65 mensajes

| Paso | Resultado |
|---|---|
| Guardado en Chatwoot | 65 de 65 |
| Registro en Loopchat (`messages`) | 65 de 65, **sin texto**: la única copia del texto es Chatwoot |
| API sin `before` | últimos 20, `hasOlder: true` |
| API pidiendo páginas anteriores | 20 + 20 + 20 + 5 = 65, en orden y sin repetir |
| Pantalla al abrir, recargar y volver a entrar | solo los últimos 20; no hay botón ni desplazamiento que pida más |

## Causas

1. **Principal.** `src/components/inbox/inbox.tsx` pide `/api/v1/conversations/:id` sin `before`; `thread.tsx` y `chat-panel.tsx` no usan `hasOlder`. Afecta a todo chat con más de 20 mensajes, de cualquier empresa.
2. **Chat resuelto que vuelve a escribir.** Chatwoot abre otra conversación (`lock_to_single_conversation` está apagado por defecto y Loopchat no lo cambia). El chat nuevo arranca vacío y el anterior sale de la lista, que por defecto filtra "Abiertas". Reabrir a mano conserva la misma conversación. El anterior se ve en "Resueltas"/"Todas" y en la ficha del contacto.
3. **`hasOlder` se equivoca** (`src/server/services/conversations.ts`). Cuenta después de quitar los mensajes internos de Chatwoot, que ocupan lugar en la página de 20: con 3 internos se ven 17 y dice que no hay más. Con 20 internos seguidos el chat se ve vacío. No alcanza con agregar un botón.
4. **Envíos fallidos repetidos.** Se agregan a todas las páginas, no solo a la que corresponde.
5. **"Cargar más" de la lista** corta por hora (`lt lastMessageAt`): saltea chats con la misma hora exacta que el último visible.

Riesgo menor: los avisos de estado se procesan en paralelo y sin orden. Cerrar, abrir y cerrar en milisegundos dejó una vez el estado viejo; no se repitió en 8 intentos.

## Limpiezas revisadas

| Tarea | Efecto sobre el historial |
|---|---|
| Loopchat, purga diaria (`ops.ts`) | Borra copias crudas de webhooks de más de 30 días y trabajos terminados. No toca mensajes ni conversaciones (probado). |
| Chatwoot, `RemoveOrphanConversationsJob`, cada 12 h | **Borra** conversaciones cuyo contacto o bandeja ya no existe. Solo ocurre si alguien los elimina en Chatwoot. |
| Chatwoot, contactos de bandeja viejos | Apagado por defecto; solo los que no tienen conversaciones. |
| Chatwoot, cierre automático | Cierra, no borra. Apagado salvo que se configure en la cuenta. |
| Desconectar un número | No borra la bandeja. |

## Qué se puede recuperar

- Oculto o repartido: todo, está en Chatwoot. No hace falta restaurar nada.
- Borrado en Chatwoot: solo desde un backup (local 14 días, externo 7, valores por defecto) o, si pasaron menos de 30 días, desde la copia cruda del webhook. Esa ventana se acorta cada día.

## Auditoría de producción (solo lectura, pendiente)

`scripts/vps/audit-readonly.sh` se copia al VPS y se corre ahí: **no hace falta desplegar nada**.

```
sudo bash audit-readonly.sh
```

1. **Versión que corre:** compara el código dentro de los contenedores con los commits de `/opt/loopchat`. La rama o el commit de la carpeta, solos, no prueban qué corre.
2. **Cantidades** por empresa, sin textos ni teléfonos. "YA NO ESTÁN en Chatwoot" mayor que 0 significa **hubo borrado**. "Sin registro en Loopchat": evento perdido o anterior a la conexión; el texto está en Chatwoot.
3. **Backups:** cantidad, fecha más vieja y más nueva (local, externa y manuales).

Las sesiones de base van en solo lectura (PostgreSQL rechaza cualquier escritura). Probada con dos bases ficticias y un docker simulado; **no** contra el VPS.

Límite: no detecta un mensaje que nunca llegó ni a Chatwoot ni a Loopchat, y las fechas de los backups no prueban que se puedan restaurar.

## Opciones

| | Qué hace | Costo y riesgo |
|---|---|---|
| **A** | "Ver mensajes anteriores" en el chat y corrección de las causas 3, 4 y 5 | Bajo. Sin migración ni cambios en Chatwoot. No une los chats repartidos. |
| **B (implementada)** | A + al llegar al principio, sigue con las conversaciones anteriores del mismo contacto, separadas por fecha y estado | Medio. Sin migración; recupera también lo viejo. |
| **C** | Activar conversación única en Chatwoot | Solo sirve hacia adelante; cambia producción y cómo se reabre el bot. Podría sumarse después. |
| **D** | Guardar copia del texto en Loopchat | Alto: migración, privacidad y retención. Solo si la auditoría muestra borrados. |

Pruebas: `tests/unit/thread-history.test.ts`, `tests/integration/history.test.ts` y `tests/e2e/history.spec.ts`.
