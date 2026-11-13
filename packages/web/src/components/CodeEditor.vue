<template>
  <div ref="host" class="cm-host"></div>
</template>

<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { basicSetup } from 'codemirror'
import { Compartment, EditorState, Transaction } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import { json } from '@codemirror/lang-json'

const props = withDefaults(
  defineProps<{
    modelValue: string
    readonly?: boolean
    jsonMode?: boolean
  }>(),
  { readonly: false, jsonMode: false },
)

const emit = defineEmits<{ 'update:modelValue': [value: string] }>()

const host = ref<HTMLElement | null>(null)
let view: EditorView | null = null
const readOnlyComp = new Compartment()
const langComp = new Compartment()

// 每次按键都把整篇文本 emit 上去会让父组件的 dirty/computed 每键重算一遍（大文件明显卡）。
// 这里攒 300ms 再抛；失焦和卸载时立刻冲掉，避免父组件拿到过期文本。
const EMIT_DELAY = 300
let emitTimer: ReturnType<typeof setTimeout> | null = null
let pendingText = ''

function flush(): void {
  if (emitTimer) {
    clearTimeout(emitTimer)
    emitTimer = null
  }
  if (pendingText === '') return
  const text = pendingText
  pendingText = ''
  emit('update:modelValue', text)
}

function scheduleEmit(text: string): void {
  pendingText = text
  if (emitTimer) clearTimeout(emitTimer)
  emitTimer = setTimeout(() => {
    emitTimer = null
    flush()
  }, EMIT_DELAY)
}

function cancelPending(): void {
  if (emitTimer) {
    clearTimeout(emitTimer)
    emitTimer = null
  }
  pendingText = ''
}

const theme = EditorView.theme({
  '&': { fontSize: '12.5px', height: '100%', backgroundColor: '#ffffff' },
  '.cm-scroller': { fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace', lineHeight: '1.6' },
  '.cm-content': { padding: '8px 0' },
  '&.cm-focused': { outline: 'none' },
  '.cm-gutters': { backgroundColor: '#fbfcfd', color: '#94a3b8', border: 'none', borderRight: '1px solid #eef1f4' },
})

onMounted(() => {
  if (!host.value) return
  view = new EditorView({
    parent: host.value,
    state: EditorState.create({
      doc: props.modelValue,
      extensions: [
        basicSetup,
        theme,
        readOnlyComp.of(EditorState.readOnly.of(props.readonly)),
        langComp.of(props.jsonMode ? json() : []),
        EditorView.updateListener.of((u) => {
          // 只处理用户输入（打字/删除/粘贴/撤销，都带 userEvent 注解）；
          // watch 里的程序回写不带注解，不会被抛回去，防自触发循环
          if (u.docChanged && u.transactions.some((tr) => tr.annotation(Transaction.userEvent) != null)) {
            scheduleEmit(u.state.doc.toString())
          }
        }),
        EditorView.domEventHandlers({
          blur: () => {
            flush()
            return false
          },
        }),
      ],
    }),
  })
})

watch(
  () => props.modelValue,
  (v) => {
    if (view && v !== view.state.doc.toString()) {
      // 外部改了内容（切换文件 / 放弃改动 / 还原历史）：丢掉还没抛出去的旧文本
      cancelPending()
      view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: v } })
    }
  },
)

watch(
  () => props.readonly,
  (v) => {
    view?.dispatch({ effects: readOnlyComp.reconfigure(EditorState.readOnly.of(v)) })
  },
)

watch(
  () => props.jsonMode,
  (v) => {
    view?.dispatch({ effects: langComp.reconfigure(v ? json() : []) })
  },
)

onBeforeUnmount(() => {
  // 卸载时不补发：父组件在切换文件/保存前会主动调 flush()，
  // 这里再 emit 只会把上一篇的旧文本灌进新的 active。
  cancelPending()
  view?.destroy()
  view = null
})

// 父组件在「保存 / 放弃改动 / 切换文件 / 离开路由」前调用，确保拿到的是最新文本
defineExpose({ flush })
</script>
