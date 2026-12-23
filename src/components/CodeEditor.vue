<script setup lang="ts">
/** Thin CodeMirror 6 wrapper: SQL highlighting, line numbers, auto-indent, optional read-only, error-line marks. */
import { onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { Compartment, EditorState, StateEffect, StateField } from '@codemirror/state'
import { tags as t } from '@lezer/highlight'
import { Decoration, EditorView, drawSelection, highlightActiveLine, highlightActiveLineGutter, keymap, lineNumbers, type DecorationSet } from '@codemirror/view'
import { defaultKeymap, history, historyKeymap } from '@codemirror/commands'
import { HighlightStyle, indentOnInput, syntaxHighlighting } from '@codemirror/language'
import { MSSQL, sql } from '@codemirror/lang-sql'

const props = defineProps<{ modelValue: string; readOnly?: boolean; errorLines?: number[] }>()
const emit = defineEmits<{ 'update:modelValue': [string] }>()

const host = ref<HTMLDivElement>()
let view: EditorView | undefined
const roC = new Compartment()

const setErrors = StateEffect.define<number[]>()
const errorField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(deco, tr) {
    for (const e of tr.effects) {
      if (e.is(setErrors)) {
        const marks = e.value
          .filter((n) => n >= 1 && n <= tr.state.doc.lines)
          .map((n) => Decoration.line({ class: 'cm-errorLine' }).range(tr.state.doc.line(n).from))
        return Decoration.set(marks, true)
      }
    }
    return tr.docChanged ? Decoration.none : deco
  },
  provide: (f) => EditorView.decorations.from(f),
})

/**
 * Colours come from CSS variables (--tok-*, --fg, --accent in main.css), so switching between the light and dark
 * app theme only changes CSS. Reconfiguring a CodeMirror theme re-renders every visible line, which is slow for
 * long INSERT statements.
 */
const col = (v: string) => `rgb(var(${v}))`
const highlight = HighlightStyle.define([
  { tag: [t.keyword, t.operatorKeyword, t.modifier, t.definitionKeyword], color: col('--tok-kw') },
  { tag: [t.string, t.special(t.string)], color: col('--tok-str') },
  { tag: [t.number, t.bool, t.null, t.atom], color: col('--tok-num') },
  { tag: [t.comment, t.lineComment, t.blockComment], color: col('--tok-com'), fontStyle: 'italic' },
  { tag: [t.typeName, t.className, t.standard(t.name)], color: col('--tok-type') },
  { tag: [t.operator, t.punctuation, t.separator, t.paren, t.squareBracket], color: col('--tok-op') },
])
const baseTheme = EditorView.theme({
  '&': { color: col('--fg') },
  '.cm-cursor, .cm-dropCursor': { borderLeftColor: col('--fg') },
  '.cm-selectionBackground, .cm-content ::selection': { backgroundColor: 'rgb(var(--accent) / .28) !important' },
})
const readOnly = (ro?: boolean) => [EditorState.readOnly.of(!!ro), EditorView.editable.of(!ro)]

onMounted(() => {
  view = new EditorView({
    parent: host.value!,
    state: EditorState.create({
      doc: props.modelValue,
      extensions: [
        lineNumbers(), highlightActiveLine(), highlightActiveLineGutter(), drawSelection(), history(), indentOnInput(),
        keymap.of([...defaultKeymap, ...historyKeymap]),
        sql({ dialect: MSSQL }),
        errorField,
        baseTheme,
        syntaxHighlighting(highlight),
        roC.of(readOnly(props.readOnly)),
        EditorView.updateListener.of((u) => u.docChanged && emit('update:modelValue', u.state.doc.toString())),
      ],
    }),
  })
  view.dispatch({ effects: setErrors.of(props.errorLines ?? []) })
})
onBeforeUnmount(() => view?.destroy())

watch(() => props.modelValue, (v) => {
  if (!view) return
  const old = view.state.doc.toString()
  if (v === old) return
  // Replace only the part that differs (common prefix/suffix are kept), so a one-cell edit does not rebuild the whole document.
  let from = 0
  const max = Math.min(old.length, v.length)
  while (from < max && old.charCodeAt(from) === v.charCodeAt(from)) from++
  let endOld = old.length, endNew = v.length
  while (endOld > from && endNew > from && old.charCodeAt(endOld - 1) === v.charCodeAt(endNew - 1)) (endOld--, endNew--)
  view.dispatch({ changes: { from, to: endOld, insert: v.slice(from, endNew) } })
})
watch(() => props.readOnly, (r) => view?.dispatch({ effects: roC.reconfigure(readOnly(r)) }))
watch(() => props.errorLines, (l) => view?.dispatch({ effects: setErrors.of(l ?? []) }), { deep: true })

/** Move the cursor to a source offset and scroll it into view. */
defineExpose({
  reveal(offset: number) {
    if (!view) return
    const pos = Math.min(offset, view.state.doc.length)
    view.dispatch({ selection: { anchor: pos }, effects: EditorView.scrollIntoView(pos, { y: 'center' }) })
    view.focus()
  },
})
</script>

<template>
  <div ref="host" class="h-full min-h-0 overflow-hidden" />
</template>
