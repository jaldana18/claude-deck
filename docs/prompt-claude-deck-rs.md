# Claude Deck RS — reescritura en Rust + GPUI

Quiero reescribir mi app **Claude Deck** en **Rust + GPUI**, con una interfaz inspirada en
la de Gentle Shell desktop (`gentle-shell-gpui`), pero manejando **Claude Code** en vez de Pi. Antes de
escribir código, explora y proponme un plan por fases; espera mi visto bueno para la
fase 1.

## Contexto

- **App actual**: `C:\Users\jaldana\Documents\herramientas\claude-deck` (Electron +
  React + TypeScript, solo Windows). Lee primero su `CLAUDE.md` y `README.md`: ahí está
  la arquitectura, el flujo del chat, la resurrección de sesiones y el acceso remoto.
  **Solo lectura**: no modifiques ese repo.
- **Proyecto nuevo**: `C:\Users\jaldana\Documents\herramientas\claude-deck-rs` (créalo
  con su propio repo git).
- **Referencia de interfaz**: [gentle-shell-gpui](https://github.com/Gentleman-Programming/gentle-shell-gpui) (MIT, v0.1.39 instalada en `%LOCALAPPDATA%\Programs\Gentle Shell`);
  úsalo como referencia de GPUI, paneles, tarjetas y estilo. Si copias código, respeta
  la licencia y deja la atribución.

## Cómo hablar con Claude Code desde Rust

No hay Agent SDK para Rust. El SDK de TypeScript que usa la app actual lanza el CLI
`claude` y habla con él por stdin/stdout en JSON por líneas
(`--input-format stream-json --output-format stream-json --verbose`), con un protocolo de
control para permisos (`can_use_tool`), `interrupt` y cambio de modo de permisos en vivo.
Estudia ese protocolo en `claude-deck\node_modules\@anthropic-ai\claude-agent-sdk` y
reimpleméntalo en Rust como un crate propio y aislado (`claude-protocol` o similar), con
tests contra transcripts reales. Es la pieza de mayor riesgo: valídala primero con una
prueba mínima (enviar un mensaje, recibir streaming, interrumpir, aprobar un permiso)
antes de construir interfaz encima.

Requisitos que ya cumple la app actual y que deben seguir funcionando:

- Usar el `claude` instalado en el PC (npm global o `~/.local/bin`) y mi suscripción.
- Respetar mi configuración de Claude Code: `~/.claude` y `.claude/` del proyecto
  (agentes, skills, hooks, MCP, CLAUDE.md), con la decisión por proyecto de usar o no la
  configuración global.
- Pestañas que sobreviven al reinicio del PC, retomando la sesión con `resume`.

## La interfaz: de chat a vista de agentes

Deja de ser un chat convencional. En proyectos grandes se lee mucho más de lo que se
escribe, así que:

- **La conversación no es el centro: lo es la actividad.** La vista principal muestra
  cómo trabajan los agentes: el agente principal, los subagentes que lanza (los mensajes
  traen `parent_tool_use_id`, úsalo para armar el árbol), qué está haciendo cada uno, su
  modelo, tokens, costo y tiempo, y cómo se pasan el trabajo.
- **Llamadas a MCP visibles una por una.** Cada llamada `mcp__<servidor>__<herramienta>`
  es una tarjeta propia con servidor, herramienta, argumentos, resultado, duración y
  error si lo hubo, y se puede abrir para ver el detalle. Lo mismo para las demás
  herramientas (Bash, Edit, Read…), con los diffs renderizados.
- **El chat es una barra.** Un compositor compacto abajo (o flotante) para escribir,
  con selector de modelo y de modo de permisos, y botón de detener. Se expande cuando
  hace falta, no ocupa la pantalla.
- **Permisos como tarjetas** con Permitir / Permitir siempre / Denegar.
- **Paneles en mosaico** como en Gentle Shell: dividir, redimensionar, mover y deshacer el
  cierre; workspaces por proyecto que se guardan y restauran; un centro de mando con
  todas las sesiones en marcha.
- Una interfaz más cuidada que la actual. El sistema de diseño de la app actual está en
  `claude-deck\UI mockups for Claude Deck\` (tokens `cd-*`, tema claro crema con acento
  terracota y variante oscura cálida, Geist + JetBrains Mono): tómalo como punto de
  partida y propón mejoras, no lo copies tal cual.

## Lo que hay que conservar de Claude Deck

Como widgets o paneles acoplables:

- **Git**: grafo de ramas y commits del repo.
- **Salud / uso**: ventana de contexto ocupada con alerta cuando conviene compactar
  (y opción de autocompactar), tokens, turnos, costo y modelo de la sesión.
- **Actividad**: agentes en ejecución y plan de tareas en vivo (absorbido por la nueva
  vista de agentes).
- **Sprint** de Azure DevOps vía mi MCP `azure-devops`.
- **Panel de configuración por proyecto**: agentes, skills, hooks y MCP, con
  activar/desactivar reversible.
- Terminal PowerShell integrada (ConPTY), notificaciones de estado, búsqueda global de
  chats, paleta de comandos, modo bandeja.
- El acceso remoto desde el móvil queda **fuera de la primera versión**; diséñalo para
  poder añadirlo después.

## Un agente ODD para Claude Code

Quiero llevar el flujo **ODD** de [gentle-shell](https://github.com/Gentleman-Programming/gentle-shell) a Claude Code: un agente (en `.claude/agents/` o como
skill, lo que mejor encaje) que trabaje con sus reglas: explorar antes de cambiar, solo
lectura hasta que pida un cambio, preguntar solo decisiones reales, delegar a
subagentes solo con un motivo nombrado, verificador independiente en cambios de alto
riesgo, tests primero cuando aplique, y un documento de la tarea que se pueda retomar
tras una interrupción. Adáptalo a cómo funcionan los subagentes de Claude Code, no lo
traduzcas literal. Revisa la licencia de gentle-shell antes de reutilizar su texto.

## Restricciones del equipo

- Windows primero. Textos de la UI y comentarios de código en español.
- El PC corre otros servicios en producción: no toques los puertos 5432 ni 6379, ni
  procesos o contenedores que no sean tuyos. La app actual usa el puerto 43117; la nueva
  debe usar otro para poder convivir.
- Un proceso pesado a la vez: limita los jobs de compilación de cargo y no compiles en
  paralelo con otras tareas pesadas.
- No leas archivos `.env` ni imprimas secretos.

## Lo que espero de ti ahora

1. Explora la app actual y resume qué piezas se portan, cuáles se rediseñan y cuáles se
   descartan.
2. Propón la arquitectura en Rust (crates, cómo se comunica la UI con las sesiones de
   `claude`, persistencia) y los riesgos principales.
3. Propón fases, con una **fase 1** pequeña y demostrable: una ventana GPUI con una
   sesión de Claude Code real, la vista de agentes con tarjetas de herramientas y MCP,
   y la barra de chat.
4. Espera mi aprobación antes de implementar.
