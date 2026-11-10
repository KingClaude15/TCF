import { toastError } from '../lib/errorMessages'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useParams, useNavigate, Link, useSearchParams } from 'react-router-dom'
import toast from 'react-hot-toast'
import { ArrowLeft, Sparkles, Loader2, CheckCircle2, RotateCcw, Clock, AlertTriangle, Lock, Download, BookOpen} from 'lucide-react'
import { useAuth } from '../context/AuthContext'
import {getSujetByNumber, sujetToTasks, encodeTopicNumber, sujetDisplayTitle} from '../services/sujetsService'
import { saveDraft, getEeSubmission, submitForEvaluation, retakeSujet, retakeTask } from '../services/eeService'
import { markDayModule, getActiveDay } from '../services/progressService'
import { getActiveEvaluation } from '../services/evaluationLockService'
import { subscribeToNotifications } from '../services/notificationsService'
import ExamTimer, { clearExamTimer } from '../components/ee/ExamTimer'
import AccentPalette from '../components/ee/AccentPalette'
import AiFeedbackPanel from '../components/ee/AiFeedbackPanel'
import { computeSujetBandScore, CEFR_BAND_STYLES } from '../lib/cecrBands'
import { EE_GUIDE_PDF_URL, EE_GUIDE_TITLE, EE_GUIDE_FILENAME } from '../lib/appLinks'

const AUTOSAVE_INTERVAL_MS = 10000

export default function EESujetWorkspace() {
  const { sujetNumber } = useParams()
  const [searchParams] = useSearchParams()
  const navigate = useNavigate()
  const { user } = useAuth()
  const initialMode = searchParams.get('mode') === 'exam' ? 'exam' : 'single'
  const initialTask = Math.min(3, Math.max(1, Number(searchParams.get('task') || 1))) || 1

  useEffect(() => {
    try {
      localStorage.setItem('tcf_ee_practice_mode', initialMode)
    } catch { /* ignore */ }
  }, [initialMode])

  const [sujet, setSujet] = useState(null)
  const [tasks, setTasks] = useState([])
  const [loading, setLoading] = useState(true)
  const [step, setStep] = useState(() => Math.max(0, (initialTask || 1) - 1))
  const [texts, setTexts] = useState({})
  const [submittedTexts, setSubmittedTexts] = useState({})
  const [submissionIds, setSubmissionIds] = useState({})
  const [feedbacks, setFeedbacks] = useState({})
  const [taskStatuses, setTaskStatuses] = useState({}) // step -> 'draft'|'evaluating'|'evaluated'|'error'
  const [taskErrors, setTaskErrors] = useState({}) // step -> error_message
  const [submittingAll, setSubmittingAll] = useState(false)
  const [phase, setPhase] = useState('writing') // 'writing' | 'pending' | 'results' | 'closed-empty'
  const [expired, setExpired] = useState(false)
  const [hasStarted, setHasStarted] = useState(false)
  const [retaking, setRetaking] = useState(false)
  const [previousScores, setPreviousScores] = useState({})
  const [otherLock, setOtherLock] = useState(null) // a DIFFERENT sujet currently evaluating, blocks new submits
  const [mode, setMode] = useState(initialMode) // 'single' | 'exam'
  const [submittingOne, setSubmittingOne] = useState(false)

  useEffect(() => {
    setMode(initialMode)
    try {
      localStorage.setItem('tcf_ee_practice_mode', initialMode)
    } catch { /* ignore */ }
  }, [initialMode])

  const textareaRef = useRef(null)
  const dirtyRef = useRef(false)
  const submitLockRef = useRef(false)

  const timerKey = user ? `ee_timer_sujet_${user.id}_${sujetNumber}` : null

  const load = useCallback(async () => {
    setLoading(true)
    setPreviousScores({})
    try {
      const sujetData = await getSujetByNumber(sujetNumber)
      if (!sujetData) {
        setSujet(null)
        return
      }
      setSujet(sujetData)
      const taskList = sujetToTasks(sujetData)
      setTasks(taskList)

      const existing = await Promise.all(
        taskList.map((t) => getEeSubmission(user.id, encodeTopicNumber(sujetNumber, t.taskType)))
      )
      const nextTexts = {}
      const nextSubmitted = {}
      const nextIds = {}
      const nextFeedback = {}
      const nextStatuses = {}
      const nextErrors = {}
      existing.forEach((sub, i) => {
        if (sub) {
          nextTexts[i] = sub.final_content || sub.draft_content || ''
          nextIds[i] = sub.id
          nextStatuses[i] = sub.status
          if (sub.error_message) nextErrors[i] = sub.error_message
          if (sub.ai_feedback?.[0]) {
            nextFeedback[i] = sub.ai_feedback[0]
            nextSubmitted[i] = sub.final_content || sub.draft_content || ''
          }
        } else {
          nextTexts[i] = ''
        }
      })
      setTexts(nextTexts)
      setSubmittedTexts(nextSubmitted)
      setSubmissionIds(nextIds)
      setFeedbacks(nextFeedback)
      setTaskStatuses(nextStatuses)
      setTaskErrors(nextErrors)

      const anyEvaluating = taskList.some((_, i) => nextStatuses[i] === 'evaluating')
      const allDone = taskList.length > 0 && taskList.every((_, i) => nextFeedback[i])
      let practiceMode = 'single'
      try {
        practiceMode = localStorage.getItem('tcf_ee_practice_mode') === 'exam' ? 'exam' : 'single'
      } catch { /* ignore */ }
      if (allDone) {
        setPhase('results')
      } else if (anyEvaluating && practiceMode === 'exam') {
        // Full exam batch: waiting screen
        setPhase('pending')
      } else {
        // Single-task practice: stay on writing while one task is evaluating
        setPhase('writing')
      }

      const everWritten = Object.values(nextTexts).some((t) => t?.trim())
      setHasStarted(everWritten)
      if (!everWritten && timerKey) clearExamTimer(timerKey)

      // Is a DIFFERENT sujet currently being evaluated? If so, block new
      // submissions from here until it finishes — this is what stops a
      // stuck/slow evaluation from silently burning through the shared
      // (and small) daily Gemini quota via repeated submit attempts.
      const lock = await getActiveEvaluation(user.id, 'EE', Number(sujetNumber))
      setOtherLock(lock)
    } finally {
      setLoading(false)
    }
  // Depend on user?.id (stable string), NOT the whole `user` object.
  // Supabase re-emits onAuthStateChange with a brand-new user object on
  // every TOKEN_REFRESHED / tab-focus event. Depending on `user` caused
  // `load` to be recreated → this effect re-ran → setLoading(true) + full
  // refetch, which is exactly the "EE refreshes when I switch tabs" bug.
  }, [sujetNumber, user?.id])

  useEffect(() => {
    load()
  }, [load])

  // While this sujet is pending, live-refresh the moment its own results
  // land (the notification bell also announces it, but this saves the
  // student from having to navigate away and back if they're still here).
  const anyTaskEvaluating = Object.values(taskStatuses).some((s) => s === 'evaluating')

  useEffect(() => {
    if (!user) return
    const shouldWatch = phase === 'pending' || (phase === 'writing' && anyTaskEvaluating)
    if (!shouldWatch) return

    const unsubscribe = subscribeToNotifications(user.id, (notif) => {
      if (notif.link === `/ee/${sujetNumber}`) load()
    })
    // Fallback poll in case realtime is slow
    const id = setInterval(() => {
      if (document.visibilityState === 'visible') load()
    }, 15000)

    return () => {
      unsubscribe()
      clearInterval(id)
    }
  }, [phase, user?.id, sujetNumber, load, anyTaskEvaluating])

  const task = tasks[step]
  const wordCount = texts[step]?.trim() ? texts[step].trim().split(/\s+/).length : 0

  const persistDraft = useCallback(
    async (currentStep, currentText) => {
      const t = tasks[currentStep]
      if (!t || !currentText?.trim()) return
      try {
        const dayNumber = await getActiveDay(user.id)
        const saved = await saveDraft(user.id, {
          topicNumber: encodeTopicNumber(sujetNumber, t.taskType),
          prompt: t.prompt,
          draftContent: currentText,
          dayNumber,
        })
        setSubmissionIds((ids) => ({ ...ids, [currentStep]: saved.id }))
        dirtyRef.current = false
      } catch {
        // Silent autosave — a transient failure here shouldn't interrupt writing.
      }
    },
    [tasks, sujetNumber, user?.id]
  )

  // Refs mirror the latest step/text so the autosave interval below can be
  // set up ONCE (empty deps) instead of depending on `texts`, which changes
  // on every keystroke. Depending on `texts` was the bug: it tore down and
  // recreated the interval on every keystroke, so the 10s timer could never
  // actually complete while someone was actively typing — meaning autosave
  // effectively never fired during writing, and a refresh mid-session lost
  // the draft entirely.
  const stepRef = useRef(step)
  const textsRef = useRef(texts)
  useEffect(() => {
    stepRef.current = step
    textsRef.current = texts
  }, [step, texts])

  useEffect(() => {
    const interval = setInterval(() => {
      if (dirtyRef.current && phase === 'writing') persistDraft(stepRef.current, textsRef.current[stepRef.current])
    }, AUTOSAVE_INTERVAL_MS)
    return () => clearInterval(interval)
  }, [persistDraft, phase])

  function updateText(value) {
    setTexts((t) => ({ ...t, [step]: value }))
    dirtyRef.current = true
    if (value?.trim()) setHasStarted(true)
  }

  function handleSwitchTask(newStep) {
    if (dirtyRef.current) persistDraft(step, texts[step])
    setStep(newStep)
  }

  // Extra safety nets beyond the 10s interval: flush the draft the moment
  // the textarea loses focus, and again if the tab is hidden or the page
  // is about to unload (covers closing the tab, switching apps, or an
  // accidental refresh right after typing).
  function handleTextareaBlur() {
    if (dirtyRef.current) persistDraft(step, texts[step])
  }

  useEffect(() => {
    function flushIfDirty() {
      if (dirtyRef.current && phase === 'writing') persistDraft(stepRef.current, textsRef.current[stepRef.current])
    }
    function onVisibilityChange() {
      if (document.hidden) flushIfDirty()
    }
    window.addEventListener('beforeunload', flushIfDirty)
    document.addEventListener('visibilitychange', onVisibilityChange)
    return () => {
      window.removeEventListener('beforeunload', flushIfDirty)
      document.removeEventListener('visibilitychange', onVisibilityChange)
    }
  }, [persistDraft, phase])

  const handleSubmitAll = useCallback(
    async (auto = false) => {
      if (submitLockRef.current) return

      // Re-check the lock right before submitting (not just at page load) —
      // closes the race where another sujet started evaluating in the
      // meantime, e.g. from a second browser tab.
      const lock = await getActiveEvaluation(user.id, 'EE', Number(sujetNumber))
      if (lock) {
        setOtherLock(lock)
        if (!auto) {
          toast.error(`Une correction ${lock.kind} est déjà en cours (sujet ${lock.sujetNumber}). Attends qu'elle se termine.`)
        }
        return
      }

      submitLockRef.current = true
      setSubmittingAll(true)
      try {
        const dayNumber = await getActiveDay(user.id)
        let anySubmitted = false
        const nextStatuses = { ...taskStatuses }
        const nextErrors = { ...taskErrors }

        for (let i = 0; i < tasks.length; i++) {
          const t = tasks[i]
          const content = texts[i]
          if (!content?.trim()) continue
          if (feedbacks[i]) {
            anySubmitted = true
            continue // already evaluated in a previous sitting
          }
          if (taskStatuses[i] === 'evaluating') {
            anySubmitted = true
            continue // already submitted, waiting on this exact task
          }

          const saved = await saveDraft(user.id, {
            topicNumber: encodeTopicNumber(sujetNumber, t.taskType),
            prompt: t.prompt,
            draftContent: content,
            dayNumber,
          })

          try {
            await submitForEvaluation({
              submissionId: saved.id,
              prompt: t.prompt,
              essay: content,
              topicNumber: encodeTopicNumber(sujetNumber, t.taskType),
              taskType: t.taskType,
              minWords: t.minWords,
              maxWords: t.maxWords,
            })
            nextStatuses[i] = 'evaluating'
            delete nextErrors[i]
            anySubmitted = true
          } catch (taskErr) {
            // A 409 here means another sujet grabbed the lock between our
            // check above and this call (rare race) — stop submitting
            // further tasks, but keep whatever already got accepted.
            toastError(taskErr, `Échec de soumission — ${t.taskLabel}`)
            nextErrors[i] = taskErr.message
            break
          }
        }

        setTaskStatuses(nextStatuses)
        setTaskErrors(nextErrors)
        clearExamTimer(timerKey)

        if (!anySubmitted) {
          setPhase('closed-empty')
        } else {
          await markDayModule(user.id, dayNumber, 'ee_done')
          setTexts({})
          setPhase('pending')
          toast.success(
            auto
              ? 'Temps écoulé — sujet soumis automatiquement. Tu seras notifié(e) dès que les corrections seront prêtes.'
              : 'Sujet soumis ! Tu seras notifié(e) dès que les corrections seront prêtes.'
          )
        }
      } catch (err) {
        toastError(err, 'Erreur lors de la soumission EE')
      } finally {
        submitLockRef.current = false
        setSubmittingAll(false)
      }
    },
    [tasks, texts, feedbacks, taskStatuses, taskErrors, sujetNumber, timerKey, user?.id]
  )

  async function handleSubmitOne() {
    if (submitLockRef.current || submittingOne) return
    const t = tasks[step]
    const content = texts[step]
    if (!t) return
    if (!content?.trim()) {
      toast.error("Écris d'abord ta réponse pour cette tâche.")
      return
    }
    if (feedbacks[step]) {
      toast('Cette tâche est déjà corrigée.', { icon: '✓' })
      return
    }
    if (taskStatuses[step] === 'evaluating') {
      toast('Cette tâche est déjà en cours de correction.', { icon: '⏳' })
      return
    }

    const lock = await getActiveEvaluation(user.id, 'EE', Number(sujetNumber))
    if (lock) {
      setOtherLock(lock)
      toast.error(`Une correction ${lock.kind} est déjà en cours (sujet ${lock.sujetNumber}). Attends qu'elle se termine.`)
      return
    }

    submitLockRef.current = true
    setSubmittingOne(true)
    try {
      const dayNumber = await getActiveDay(user.id)
      const saved = await saveDraft(user.id, {
        topicNumber: encodeTopicNumber(sujetNumber, t.taskType),
        prompt: t.prompt,
        draftContent: content,
        dayNumber,
      })
      await submitForEvaluation({
        submissionId: saved.id,
        prompt: t.prompt,
        essay: content,
        topicNumber: encodeTopicNumber(sujetNumber, t.taskType),
        taskType: t.taskType,
        minWords: t.minWords,
        maxWords: t.maxWords,
      })
      setTaskStatuses((s) => ({ ...s, [step]: 'evaluating' }))
      setTaskErrors((e) => {
        const n = { ...e }
        delete n[step]
        return n
      })
      setSubmissionIds((ids) => ({ ...ids, [step]: saved.id }))
      toast.success(`${t.taskLabel} envoyée — correction en cours. Tu peux enchaîner une autre tâche.`)
      try {
        await markDayModule(user.id, dayNumber, 'ee')
      } catch {
        // non-blocking
      }
    } catch (err) {
      toastError(err, `Échec de soumission — ${t.taskLabel}`)
      setTaskErrors((e) => ({ ...e, [step]: err.message }))
    } finally {
      submitLockRef.current = false
      setSubmittingOne(false)
    }
  }

  function handleExpire() {
    setExpired(true)
    if (phase === 'writing') handleSubmitAll(true)
  }

  async function handleRetake() {
    if (retaking) return
    setRetaking(true)
    try {
      const topicNumbers = tasks.map((t) => encodeTopicNumber(sujetNumber, t.taskType))
      const scoresBeforeRetake = {}
      tasks.forEach((_, i) => {
        if (typeof feedbacks[i]?.estimated_score === 'number') scoresBeforeRetake[i] = feedbacks[i].estimated_score
      })
      setPreviousScores(scoresBeforeRetake)

      await retakeSujet(user.id, topicNumbers)
      clearExamTimer(timerKey)

      setTexts({})
      setSubmittedTexts({})
      setSubmissionIds({})
      setFeedbacks({})
      setTaskStatuses({})
      setTaskErrors({})
      setExpired(false)
      setHasStarted(false)
      setStep(0)
      setPhase('writing')
      submitLockRef.current = false
      toast.success('Sujet réinitialisé — bonne chance pour cette nouvelle tentative !')
    } catch (err) {
      toastError(err, 'Erreur lors de la soumission EE')
    } finally {
      setRetaking(false)
    }
  }

  if (loading) return <div className="h-96 animate-pulse rounded-xl2 bg-slate-200 dark:bg-slate-800" />

  if (!sujet) {
    return (
      <div className="card p-8 text-center">
        <p className="text-sm text-slate-500">Sujet introuvable.</p>
        <Link to="/ee" className="btn-primary mt-4 inline-flex">Retour</Link>
      </div>
    )
  }

  // ---- Pending view: submitted, waiting on the background evaluation ----
  if (phase === 'pending') {
    return (
      <div className="space-y-6">
        <button onClick={() => navigate('/ee')} className="flex items-center gap-1.5 text-sm font-medium text-slate-500 hover:text-brand-600">
          <ArrowLeft size={16} /> Retour aux sujets
        </button>

        <div className="card flex flex-col items-center gap-4 p-10 text-center">
          <div className="flex h-16 w-16 items-center justify-center rounded-full bg-brand-50 text-brand-600 dark:bg-brand-950 dark:text-brand-300">
            <Clock size={28} className="animate-pulse" />
          </div>
          <div>
            <h2 className="font-heading text-lg font-bold">Correction en cours</h2>
            <p className="mt-1.5 max-w-md text-sm text-slate-500 dark:text-slate-400">
              Ton sujet {sujet.sujet_number} a bien été soumis. L'IA évalue tes réponses — cela prend généralement moins de 5 minutes.
              Tu recevras une notification (en haut, à côté du bouton clair/sombre) dès que tes résultats seront prêts. Tu peux fermer
              cette page ou continuer autre chose en attendant.
            </p>
          </div>
          <Link to="/ee" className="btn-primary">Retour aux sujets EE</Link>
        </div>
      </div>
    )
  }

  // ---- Results view ----
  if (phase === 'results' || phase === 'closed-empty') {
    return (
      <div className="space-y-8">
        <button onClick={() => navigate('/ee')} className="flex items-center gap-1.5 text-sm font-medium text-slate-500 hover:text-brand-600">
          <ArrowLeft size={16} /> Retour aux sujets
        </button>

        <div>
          <span className="badge bg-ee-light text-ee-dark dark:bg-pink-950 dark:text-pink-300">Sujet {sujet.sujet_number}</span>
          {sujetDisplayTitle(sujet) ? (
            <span className="text-sm font-semibold text-slate-700 dark:text-slate-200">{sujetDisplayTitle(sujet)}</span>
          ) : null}
          <h2 className="mt-2 font-heading text-xl font-bold text-ink-900 dark:text-white">Résultats</h2>
          <p className="text-sm text-slate-500 dark:text-slate-400">
            {phase === 'closed-empty' ? "Le temps est écoulé et aucune réponse n'a été soumise." : 'Ce sujet est terminé.'}
          </p>
        </div>

        {(() => {
          const band = computeSujetBandScore(tasks.map((_, i) => feedbacks[i]?.estimated_score))
          if (!band) return null
          return (
            <div className="card flex items-center justify-between p-5">
              <div>
                <p className="text-xs font-medium uppercase tracking-wide text-slate-400">Score du sujet (moyenne des 3 tâches)</p>
                <p className="mt-1 font-heading text-2xl font-bold">{band.score} / 20</p>
              </div>
              <span className={`rounded-full px-3 py-1.5 text-sm font-bold ${CEFR_BAND_STYLES[band.cefr]}`}>{band.cefr}</span>
            </div>
          )
        })()}

        {tasks.map((t, i) => (
          <div key={t.taskType} className="space-y-3">
            <h3 className="flex items-center gap-2 text-sm font-bold">
              {feedbacks[i] && <CheckCircle2 size={16} className="text-emerald-500" />}
              {t.taskLabel}
              {feedbacks[i] && typeof previousScores[i] === 'number' && (
                <span
                  className={`ml-1 rounded-full px-2 py-0.5 text-[11px] font-semibold ${
                    feedbacks[i].estimated_score > previousScores[i]
                      ? 'bg-emerald-100 text-emerald-700 dark:bg-emerald-950 dark:text-emerald-300'
                      : feedbacks[i].estimated_score < previousScores[i]
                      ? 'bg-red-100 text-red-700 dark:bg-red-950 dark:text-red-300'
                      : 'bg-slate-100 text-slate-500 dark:bg-slate-800'
                  }`}
                >
                  {previousScores[i]}/20 → {feedbacks[i].estimated_score}/20
                  {feedbacks[i].estimated_score > previousScores[i] && ' 📈'}
                  {feedbacks[i].estimated_score < previousScores[i] && ' 📉'}
                </span>
              )}
            </h3>
            {feedbacks[i] ? (
              <AiFeedbackPanel feedback={feedbacks[i]} submittedText={submittedTexts[i]} prompt={t.prompt} />
            ) : (
              <p className="text-sm text-slate-400">Aucune réponse soumise pour cette tâche.</p>
            )}
          </div>
        ))}

        {/* Guide PDF — available after finishing a writing sujet */}
        {phase === 'results' && (
          <div className="card flex flex-col gap-4 border-ee-DEFAULT/20 bg-gradient-to-br from-pink-50 to-white p-5 dark:from-pink-950/30 dark:to-slate-900 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex items-start gap-3">
              <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-ee-DEFAULT/15 text-ee-DEFAULT">
                <BookOpen size={22} />
              </div>
              <div>
                <p className="text-sm font-bold text-ink-900 dark:text-white">{EE_GUIDE_TITLE}</p>
                <p className="mt-0.5 text-xs leading-relaxed text-slate-600 dark:text-slate-400">
                  Guide complet (PDF) : comprendre les sujets, construire tes réponses, éviter les erreurs et viser C1/C2.
                  Télécharge-le pour le relire après cette rédaction.
                </p>
              </div>
            </div>
            <a
              href={EE_GUIDE_PDF_URL}
              download={EE_GUIDE_FILENAME}
              target="_blank"
              rel="noopener noreferrer"
              className="btn-primary inline-flex shrink-0 items-center justify-center gap-2"
            >
              <Download size={16} />
              Télécharger le guide
            </a>
          </div>
        )}

        <div className="flex flex-wrap gap-3">
          <button onClick={() => navigate('/ee')} className="btn-primary">Retour aux sujets EE</button>
          <button
            onClick={async () => {
              if (retaking) return
              const t = tasks[step]
              if (!t) return
              if (!window.confirm(`Refaire uniquement ${t.taskLabel} ? Les autres tâches restent intactes.`)) return
              setRetaking(true)
              try {
                await retakeTask(user.id, encodeTopicNumber(sujetNumber, t.taskType))
                toast.success(`${t.taskLabel} réinitialisée`)
                navigate(`/ee/${sujetNumber}?mode=single&task=${t.taskType}`, { replace: true })
                window.location.reload()
              } catch (err) {
                toastError(err, 'Impossible de réinitialiser cette tâche')
                setRetaking(false)
              }
            }}
            disabled={retaking}
            className="btn-outline"
          >
            {retaking ? <Loader2 size={16} className="animate-spin" /> : <RotateCcw size={16} />}
            Refaire cette tâche
          </button>
          <button onClick={handleRetake} disabled={retaking} className="btn-secondary">
            {retaking ? <Loader2 size={16} className="animate-spin" /> : <RotateCcw size={16} />}
            Refaire tout le sujet (3 tâches)
          </button>
        </div>
      </div>
    )
  }

  // ---- Writing view ----
  const hasFailedTasks = Object.keys(taskErrors).length > 0

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <button
          onClick={() => navigate('/ee')}
          className="flex items-center gap-1.5 text-sm font-medium text-slate-500 hover:text-brand-600"
        >
          <ArrowLeft size={16} /> Retour aux sujets
        </button>
        {mode === 'exam' && timerKey && <ExamTimer storageKey={timerKey} armed={hasStarted} onExpire={handleExpire} />}
      </div>

      {otherLock && (
        <div className="card flex items-start gap-3 border-amber-200 bg-amber-50 p-4 text-sm text-amber-800 dark:border-amber-900 dark:bg-amber-950/40 dark:text-amber-300">
          <Lock size={18} className="mt-0.5 shrink-0" />
          <div>
            <p className="font-semibold">Une autre correction est en cours</p>
            <p className="mt-0.5">
              Le sujet {otherLock.kind} {otherLock.sujetNumber} est encore en cours d'évaluation. Pour ne pas gaspiller le quota IA partagé,
              termine ou attends cette correction avant de soumettre un nouveau sujet.
            </p>
            <Link to={otherLock.link} className="mt-1.5 inline-block font-semibold underline">
              Voir ce sujet →
            </Link>
          </div>
        </div>
      )}

      {hasFailedTasks && (
        <div className="card space-y-1.5 border-red-200 bg-red-50 p-4 text-sm text-red-700 dark:border-red-900 dark:bg-red-950/40 dark:text-red-300">
          <p className="flex items-center gap-1.5 font-semibold">
            <AlertTriangle size={16} /> Une ou plusieurs tâches n'ont pas pu être évaluées
          </p>
          {tasks.map((t, i) =>
            taskErrors[i] ? (
              <p key={t.taskType} className="text-xs">
                <span className="font-semibold">{t.taskLabel} :</span> {taskErrors[i]}
              </p>
            ) : null
          )}
          <p className="text-xs">Ton texte a été conservé — tu peux réessayer avec le bouton ci-dessous.</p>
        </div>
      )}

      <div className="flex gap-2">
        {tasks.map((t, i) => (
          <button
            key={t.taskType}
            onClick={() => handleSwitchTask(i)}
            className={`flex-1 rounded-lg border p-2.5 text-center text-xs font-semibold transition-colors ${
              step === i
                ? 'border-brand-500 bg-brand-50 text-brand-700 dark:bg-brand-950 dark:text-brand-300'
                : 'border-slate-200 text-slate-500 dark:border-slate-700'
            }`}
          >
            {t.taskLabel}
            {taskErrors[i] && <span className="ml-1 text-red-500">!</span>}
            {!taskErrors[i] && texts[i]?.trim().length > 0 && <span className="ml-1 text-amber-500">●</span>}
          </button>
        ))}
      </div>

      {expired && (
        <div className="card border-red-200 bg-red-50 p-4 text-sm text-red-700 dark:border-red-900 dark:bg-red-950/40 dark:text-red-300">
          Le temps imparti (60 minutes) est écoulé — soumission automatique en cours...
        </div>
      )}

      <div>
        <span className="text-xs font-bold uppercase text-ee-DEFAULT">
          Sujet {sujet.sujet_number} — {task.taskLabel}
        </span>
        <h2 className="mt-1 whitespace-pre-line text-base font-bold leading-snug">{task.prompt}</h2>
        <p className="mt-1 text-xs text-slate-400">
          Longueur attendue : {task.minWords}–{task.maxWords} mots
        </p>
      </div>

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-[1fr_260px]">
        <div className="space-y-3">
          <div className="card p-4">
            <textarea
              ref={textareaRef}
              value={texts[step] || ''}
              onChange={(e) => updateText(e.target.value)}
              onBlur={handleTextareaBlur}
              rows={14}
              disabled={submittingAll || submittingOne || taskStatuses[step] === 'evaluating' || !!feedbacks[step]}
              className="w-full resize-none border-0 bg-transparent text-sm leading-relaxed focus:outline-none disabled:opacity-60"
              placeholder="Écris ta réponse ici..."
            />
            <div className="mt-2 flex items-center justify-between border-t border-slate-100 pt-3 text-xs dark:border-slate-800">
              <span className={wordCount < task.minWords || wordCount > task.maxWords ? 'font-semibold text-amber-500' : 'text-emerald-500'}>
                {wordCount} mots (attendu : {task.minWords}–{task.maxWords})
              </span>
              <span className="text-slate-400">Enregistrement automatique</span>
            </div>
          </div>

          {mode === 'single' ? (
            <>
              {feedbacks[step] ? (
                <div className="space-y-3">
                  <div className="rounded-xl border border-emerald-100 bg-emerald-50 px-3 py-2 text-xs font-semibold text-emerald-800 dark:border-emerald-900 dark:bg-emerald-950/40 dark:text-emerald-300">
                    Cette tâche a déjà été corrigée
                    {typeof feedbacks[step]?.estimated_score === 'number'
                      ? ` — ${feedbacks[step].estimated_score}/20`
                      : ''}
                    . Consulte le détail ci-dessous ou refais-la.
                  </div>
                  <AiFeedbackPanel
                    feedback={feedbacks[step]}
                    submittedText={submittedTexts[step] || texts[step]}
                    prompt={task.prompt}
                    taskLabel={task.taskLabel}
                  />
                  <button
                    type="button"
                    disabled={retaking}
                    onClick={async () => {
                      if (retaking || !task) return
                      if (
                        !window.confirm(
                          `Refaire uniquement ${task.taskLabel} ? Ta copie actuelle et sa correction seront effacées. Les autres tâches restent intactes.`
                        )
                      ) {
                        return
                      }
                      setRetaking(true)
                      try {
                        await retakeTask(user.id, encodeTopicNumber(sujetNumber, task.taskType))
                        toast.success(`${task.taskLabel} réinitialisée — tu peux réécrire.`)
                        // Clear local state for this step only
                        setTexts((prev) => ({ ...prev, [step]: '' }))
                        setSubmittedTexts((prev) => {
                          const n = { ...prev }
                          delete n[step]
                          return n
                        })
                        setFeedbacks((prev) => {
                          const n = { ...prev }
                          delete n[step]
                          return n
                        })
                        setTaskStatuses((prev) => {
                          const n = { ...prev }
                          delete n[step]
                          return n
                        })
                        setSubmissionIds((prev) => {
                          const n = { ...prev }
                          delete n[step]
                          return n
                        })
                        setPhase('writing')
                        navigate(`/ee/${sujetNumber}?mode=single&task=${task.taskType}`, { replace: true })
                      } catch (err) {
                        toastError(err, 'Impossible de réinitialiser cette tâche')
                      } finally {
                        setRetaking(false)
                      }
                    }}
                    className="btn-primary w-full"
                  >
                    {retaking ? <Loader2 size={16} className="animate-spin" /> : <RotateCcw size={16} />}
                    Refaire cette tâche
                  </button>
                </div>
              ) : (
                <>
                  <button
                    type="button"
                    onClick={handleSubmitOne}
                    disabled={
                      submittingOne ||
                      submittingAll ||
                      !!otherLock ||
                      taskStatuses[step] === 'evaluating'
                    }
                    className="btn-primary w-full"
                  >
                    {submittingOne || taskStatuses[step] === 'evaluating' ? (
                      <Loader2 size={16} className="animate-spin" />
                    ) : (
                      <Sparkles size={16} />
                    )}
                    {taskStatuses[step] === 'evaluating'
                      ? 'Correction en cours…'
                      : submittingOne
                      ? 'Envoi en cours…'
                      : otherLock
                      ? 'Une autre correction est en cours'
                      : `Soumettre ${task?.taskLabel || 'cette tâche'}`}
                  </button>
                  <p className="text-center text-xs text-slate-400">
                    Seule cette tâche est envoyée à l&apos;IA. Les autres ne sont pas touchées. Tu peux les faire plus
                    tard dans la section entraînement.
                  </p>
                </>
              )}
            </>
          ) : (
            <>
              <button
                type="button"
                onClick={() => handleSubmitAll(false)}
                disabled={submittingAll || !!otherLock}
                className="btn-primary w-full"
              >
                {submittingAll ? <Loader2 size={16} className="animate-spin" /> : <Sparkles size={16} />}
                {submittingAll
                  ? 'Envoi en cours...'
                  : otherLock
                  ? 'Une autre correction est en cours'
                  : 'Soumettre le sujet (3 tâches)'}
              </button>
              <p className="text-center text-xs text-slate-400">
                La soumission envoie les trois tâches à l&apos;IA puis clôture ce sujet. Les résultats arrivent par
                notification.
              </p>
            </>
          )}
        </div>

        <div className="lg:sticky lg:top-20 lg:self-start">
          <AccentPalette textareaRef={textareaRef} value={texts[step] || ''} onChange={updateText} />
        </div>
      </div>
    </div>
  )
}
