# Dhundh demo video: voiceover script

Video: `docs/video/dhundh-demo.mp4`, 1920×1080, 30 fps, **2:14.6** long (under the 2:50 limit).
Recorded with `node scripts/record-demo.mjs` from the running app (`?demo=1&capture=1`). The page runs
on a virtual clock that moves 1/30 s per video frame, so the beats land at the same timestamps every time
the video is rendered. The audio track has only soft chimes at the app's warning beats. Record the
voice over it.

Pace: about 2.5 words a second. Each line fits its window with a little air. Every **[AWS]** note says
which AWS service the beat shows. Say the service name out loud, because the judges check that AWS
is visible and heard in the video.

Ground rules for the narrator: plain words, no hype. Dhundh does **not** see through fog. It measures
how far you can see and passes on what the cars ahead saw. Do not say "AI sees the truck in the fog".

---

### 0:00 – 0:04 · Title card
> Dhundh. That's Hindi for fog.

### 0:04 – 0:10 · Intro: pre-dawn on NH-44
> Every winter, fog on north Indian highways causes pile-ups. This is NH-44, Delhi to Panipat, before dawn. The only hardware is a phone on the dashboard.

### 0:10 – 0:17 · Crowd warning (chime)
> Three cars up ahead have already driven into fog near Murthal. Their reports went to the cloud, and once three different cars agreed, the cell turned red: confirmed. We get the warning more than two kilometres before we reach the fog.

**[AWS]** Reports go in through **API Gateway** to **Lambda** and are stored in **DynamoDB**. **Step Functions** runs the confirm rule: three distinct cars.

### 0:17 – 0:24 · Words
> The safe speed comes from stopping-distance physics, not from a language model. **Amazon Bedrock**, using Nova 2 Lite, only rewords the sentence. If it changes a single number, we throw its version away and use the template.

**[AWS]** **Bedrock Nova 2 Lite**, with a guard on every number.

### 0:24 – 0:36 · Voice
> The warning is spoken in Hindi or English, with a chime first. It never repeats itself within twenty seconds. The bubble on the left shows what was spoken and when, so you can tell it apart from the live banner.

**[AWS]** **Amazon Polly**, voice Kajal, hi-IN and en-IN. (In this local recording the speech is on-device. The deployed app calls Polly.)

### 0:36 – 0:57 · Approach (fast-forward, then real time)
> We skipped ahead at four times speed. The driver eases off before the wall of fog, as the co-pilot asked. On the map on the right you can see the simulated cars ahead, the red confirmed cell, and our own arrow closing in on it.

### 0:57 – 1:06 · Inside the bank (danger, then severe)
> Now we're inside. The camera measures visibility from how fast the road fades into the haze. On screen, the camera's estimate sits next to the simulator's true value, so you can check it. They stay close.

**[AWS]** None on this beat. The estimator runs entirely on the phone, with no network needed.

### 1:06 – 1:14 · Weak-tail-light truck (chime)
> A slow truck with weak tail lights. The detector finds the pair of red lights, works out the distance from the gap between them, and calls it out: "Truck ahead, keep your distance."

### 1:14 – 1:22 · My report
> Our phone reports too. One more car in this cell makes the warning stronger for everyone behind us.

**[AWS]** Same path again: **API Gateway**, **Lambda**, **DynamoDB**. Watch the Cloud events log on the right.

### 1:22 – 1:43 · Sunrise
> The sun comes up and the bank thins. The camera's estimate climbs with it, frame by frame, from about forty metres to several hundred. The safe speed rises with it, but never faster than the physics allows.

### 1:43 – 1:53 · Clearing (cell turns blue)
> Cars leaving the bank now see more than four hundred metres. Once enough of them agree, the cell turns blue: clearing. Nobody has to remember to switch the warning off.

**[AWS]** **Step Functions** keeps watching the cell: clearing, and after twenty minutes with no reports, expired.

### 1:53 – 2:08 · Outro (app end card fades in near 2:06)
> Dhundh doesn't see through fog. It tells you how far you can see, and what the cars ahead already saw. Every car on the road becomes a fog sensor for the cars behind it.

### 2:08 – 2:14 · End card: architecture
> Camera, on-device estimator, API Gateway and Lambda, DynamoDB, Step Functions, then Bedrock and Polly, out to every car behind. Built on AWS.

---

Word count is about 400 words in 2:14, which leaves pauses. If the read runs long, cut the second sentence of the Voice and Approach beats first.
