import './prepare.mjs'
import { withIsolatedModel } from '../episodic-codex.mjs'
import { all } from './fixtures.mjs'
import { model,present,save,read,expansion } from './shared.mjs'
import { evaluate,answerJobs,developerInstructions } from './evaluate.mjs'

if (all.every(q=>present(expansion(q).id))){
  const jobs=answerJobs(evaluate())
  const pending=jobs.filter(j=>!present(j.id))
  console.log('answer inputs',jobs.length,'remaining',pending.length)
  for(const job of jobs)if(present(job.id)&&read(job.id).digest!==job.digest)throw new Error('stale answer')
  if(process.argv.includes('--live')&&pending.length){
    await withIsolatedModel({model,developerInstructions},async request=>{
      for(const {conditions,...job} of pending){
        const row=await request(job)
        save(job.id,row)
        console.log('answered',row.ms)
      }
    })
  }
}
