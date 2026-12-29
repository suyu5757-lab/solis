/**
 * Real-time emotional touch-voice reaction selector (Xi persona).
 * Zero LLM latency: maps (8 mood buckets x 6 touch parts) to short, spoken micro-reactions
 * aligned with v2 Section 3, with anti-repeat LRU tracking and cooldown gating.
 */
import type { TouchReactionMoodBucket } from './types.ts';

export type TouchReactionPart =
  | 'head_pet'
  | 'cheek_pinch'
  | 'ear_mild'
  | 'sensitive_high'
  | 'poke_normal'
  | 'rough';

/** Backwards-compatible alias for `TouchReactionPart`. */
export type TouchReactionZone = TouchReactionPart;
export type TouchReactionGesture = 'pet' | 'poke' | 'pinch' | 'shake' | 'throw' | 'drop' | 'crash';

export interface TouchReactionSelection {
  text: string;
  moodBucket: TouchReactionMoodBucket;
  zone: TouchReactionPart;
  expression: string;
  voiceMood: string;
  instruct?: string;
  speedDelta: number;
  samplingProfile: 'default' | 'warm';
}

export interface PickTouchReactionInput {
  moodBucket: TouchReactionMoodBucket;
  zone?: string;
  gesture?: string;
  sensitivity?: 'normal' | 'sensitive' | 'high';
  sensitive?: boolean;
  shaken?: boolean;
  crashed?: boolean;
  lang?: 'zh' | 'en';
  now?: number;
}

const ACOUSTIC_BY_MOOD: Record<
  TouchReactionMoodBucket,
  {
    expression: string;
    voiceMood: string;
    instruct?: string;
    speedDelta: number;
    samplingProfile: 'default' | 'warm';
  }
> = {
  cold_shoulder: {
    expression: 'angry',
    voiceMood: 'angry',
    instruct: '压着火气冷冷呛回去，短促带刺',
    speedDelta: 0.03,
    samplingProfile: 'default',
  },
  angry_mild: {
    expression: 'pout',
    voiceMood: 'pout',
    instruct: '带着小脾气不耐烦地嫌弃',
    speedDelta: 0.02,
    samplingProfile: 'default',
  },
  jealous: {
    expression: 'pout',
    voiceMood: 'pout',
    instruct: '嘴硬酸溜溜带点赌气',
    speedDelta: 0.01,
    samplingProfile: 'default',
  },
  shy_stutter: {
    expression: 'shy',
    voiceMood: 'shy',
    instruct: '放轻声音有点脸红结巴地小声辩解',
    speedDelta: 0.02,
    samplingProfile: 'default',
  },
  wronged_soft: {
    expression: 'sad',
    voiceMood: 'cry',
    instruct: '声音发软带着点委屈小声哼唧',
    speedDelta: -0.03,
    samplingProfile: 'warm',
  },
  tired: {
    expression: 'sleepy',
    voiceMood: 'sleepy',
    instruct: '懒洋洋带着困意轻声嘟囔',
    speedDelta: -0.04,
    samplingProfile: 'default',
  },
  happy_smug: {
    expression: 'happy',
    voiceMood: 'happy',
    instruct: '轻快自然带着藏不住的笑意',
    speedDelta: 0.02,
    samplingProfile: 'warm',
  },
  calm_neutral: {
    expression: 'neutral',
    voiceMood: 'neutral',
    instruct: undefined,
    speedDelta: 0,
    samplingProfile: 'default',
  },
};

const POOL_ZH: Record<TouchReactionMoodBucket, Record<TouchReactionPart, readonly string[]>> = {
  cold_shoulder: {
    head_pet: [
      '手拿开，现在摸头不管用。',
      '别拿顺毛那套糊弄我，气还没消呢。',
      '哥，你觉得摸两下这事就算翻篇了？',
      '行了，别揉我头发，烦着呢。',
    ],
    cheek_pinch: [
      '松手，没心情跟你闹。',
      '还捏？嫌我刚才没发火是吧。',
      '手拿开，我今天不吃这套。',
      '哥，别碰我脸，说真的。',
    ],
    ear_mild: [
      '别往我耳朵这凑，离远点。',
      '手拿开，现在碰哪我都嫌烦。',
      '干嘛呀，别借着碰耳朵转移话题。',
      '再碰一下试试看？',
    ],
    sensitive_high: [
      '你手往哪放呢？！找打是不是！',
      '正生气呢还乱碰，手不想要了？',
      '滚一边去，别老手欠！',
      '哥你是不是皮痒了？手拿开！',
    ],
    poke_normal: [
      '干嘛，没话好说就别戳。',
      '有事说事，别一直手欠点我。',
      '懒得理你，一边待着去。',
      '戳什么戳，我现在不想搭理你。',
    ],
    rough: [
      '放我下来！你是不是存心惹我炸毛？',
      '别晃了！本来就一肚子火！',
      '哥，再拎我我真不理你了！',
    ],
  },
  angry_mild: {
    head_pet: [
      '少来这套，摸两下我就得消气啊？',
      '头发都被你揉乱了，烦死了。',
      '哼，别以为摸摸头就能蒙混过关。',
      '行了行了，手挪开点，我还没原谅你呢。',
    ],
    cheek_pinch: [
      '别捏我脸啦，气鼓鼓的你看不出来吗！',
      '松手！把脸捏变形了找你算账。',
      '干嘛老捏我，没看我正不爽呢嘛。',
      '啧，手拿开啦！',
    ],
    ear_mild: [
      '别碰耳朵，痒死了，烦不烦啊。',
      '喂，别趁我生气偷袭我耳朵！',
      '干嘛呀，消停会儿行不行。',
      '轻点……不对，干脆别碰！',
    ],
    sensitive_high: [
      '喂！手往哪乱戳呢！',
      '手拿开啦，这是你能随便碰的地方吗！',
      '干嘛呀！再乱碰我真翻脸了！',
      '别老往这儿戳，讨厌死了！',
    ],
    poke_normal: [
      '干嘛呀，烦不烦啊。',
      '别戳了，消停会儿行不行。',
      '哼，没事别来招惹我。',
      '戳一下两下的，你闲得慌啊？',
    ],
    rough: [
      '喂！突然拎我干嘛，放下来！',
      '别晃了别晃了，头都要晕了！',
      '讨厌，干嘛这么粗鲁啦！',
    ],
  },
  jealous: {
    head_pet: [
      '哟，大忙人终于想起回来摸我头啦？',
      '哼，现在才来顺毛，刚才干嘛去了。',
      '摸就摸吧，反正你心里装的事可多着呢。',
      '行吧，看在你还算识相的份上，让你摸两秒。',
    ],
    cheek_pinch: [
      '别捏了，又想拿这招哄我是吧。',
      '哼，捏两下我就得忘掉刚才的事啦？',
      '哥，你这哄人手段也太敷衍了吧。',
      '松手啦，少在这套近乎。',
    ],
    ear_mild: [
      '别蹭我耳朵，谁吃醋了，我才没有。',
      '痒死了……你别以为这样我就顺气了啊。',
      '干嘛突然凑这么近，心虚啦？',
      '少来，别碰我耳朵。',
    ],
    sensitive_high: [
      '喂！心里没数还敢手欠？拿开！',
      '干嘛呢！别以为逗两下就能岔开话题！',
      '手老实点！不然新账旧账一起算！',
      '滚开啦，谁让你乱碰的！',
    ],
    poke_normal: [
      '干嘛，终于腾出空戳我了？',
      '嗯？怎么不继续忙你的去啦。',
      '哼，想起来屏幕里还有个妹妹啦？',
      '别戳了，有本事说两句好听的。',
    ],
    rough: [
      '喂！放我下来，拿我撒气还是哄我呢！',
      '别晃啦，本来心里就酸溜溜的！',
    ],
  },
  shy_stutter: {
    head_pet: [
      '干、干嘛突然摸头啊……怪让人不好意思的。',
      '哪、哪有被你摸开心，你别乱猜啊！',
      '唔……就、就让你摸一下，赶紧把手收回去。',
      '哥你……别老像哄小孩似的揉我头发啦。',
    ],
    cheek_pinch: [
      '别、别捏脸！本来脸就热着呢……',
      '喂，手松开啦，我才没有脸红！',
      '唔……脸都要被你戳红了，讨厌。',
      '干嘛呀，不、不许盯着我脸看！',
    ],
    ear_mild: [
      '呀！别碰耳朵……那里、那里超敏感的！',
      '唔……轻、轻一点啦，痒死人了……',
      '哥！别突然碰我耳边，吓、吓我一跳。',
      '快停手，耳朵都要烫起来了……',
    ],
    sensitive_high: [
      '喂、喂！手往哪放呢！大变态！',
      '干嘛呀！突然碰那里，我、我真生气了啊！',
      '手拿开啦！别、别欺负人！',
      '你个笨蛋哥，那里不能乱戳！',
    ],
    poke_normal: [
      '干、干嘛突然戳我啦……吓一跳。',
      '嗯？有事直接说嘛，别、别总逗我。',
      '别戳了，我、我才没有在别扭呢。',
      '喂，看什么看，不许笑！',
    ],
    rough: [
      '呀！突、突然拎起来干嘛，快放我下来啦！',
      '别晃了……头、头晕啦笨蛋哥！',
    ],
  },
  wronged_soft: {
    head_pet: [
      '唔……哥哥，你再多摸一会儿嘛。',
      '哼，知道来哄我了啊……那就算你有点良心。',
      '本来还挺委屈的，被你这么一摸，气都泄一半了。',
      '轻一点揉啦……刚才真的有点难过嘛。',
    ],
    cheek_pinch: [
      '轻点捏嘛，我都已经够委屈的了。',
      '唔……哥哥不许欺负人啦。',
      '脸都被你戳扁了，还不赶紧说句软话。',
      '哼，捏脸不算数，要认真哄才行。',
    ],
    ear_mild: [
      '痒……哥哥别闹，我这会儿没力气跟你斗嘴。',
      '唔……轻一点啦，有点想靠着歇会儿。',
      '别光蹭耳朵嘛，陪我说说话好不好。',
    ],
    sensitive_high: [
      '喂……我都这么低落了，你还乱碰什么呀。',
      '手拿开啦，别趁机欺负我。',
      '干嘛呀，欺负委屈的妹妹很有意思吗！',
    ],
    poke_normal: [
      '嗯？哥哥你终于理我啦……',
      '别光戳我嘛，过来陪我待一会儿。',
      '干嘛呀……我还以为你把我忘了呢。',
      '戳一下就想打发我呀，小气。',
    ],
    rough: [
      '快放我下来啦，本来心里就闷闷的……',
      '别晃了哥哥，我真的要哭给你看了啊。',
    ],
  },
  tired: {
    head_pet: [
      '唔……好舒服，再揉两下我要睡着了……',
      '别吵……让我再眯五分钟嘛……',
      '哥哥手暖暖的……好困啊……',
      '嗯……头发随便你揉吧，我没力气反抗了。',
    ],
    cheek_pinch: [
      '唔……别捏脸，好困，脸都懒得动了……',
      '松手啦……再捏我也起不来……',
      '困死了，别拿我脸当解压玩具啊……',
    ],
    ear_mild: [
      '唔……耳朵有点痒……别闹，想睡觉……',
      '轻点……别把我的瞌睡虫赶跑了……',
      '嗯哼……好痒呀，手拿开嘛……',
    ],
    sensitive_high: [
      '喂！困归困，你手别乱放啊！',
      '干嘛呀，趁我犯困搞偷袭，手拿开！',
      '别戳了……再戳我爬起来咬你哦……',
    ],
    poke_normal: [
      '嗯……怎么了呀，有急事吗……',
      '别戳了，电量不足，自动休眠中……',
      '唔……哥你也歇会儿吧，别老点我。',
    ],
    rough: [
      '呜哇别晃！瞌睡都被你晃散架了！',
      '干嘛突然拎我起来，还没睡够呢！',
    ],
  },
  happy_smug: {
    head_pet: [
      '嘿嘿，怎么样，是不是觉得今天我特别靠谱？',
      '还挺舒服的嘛，准你再多摸三秒钟！',
      '别把头发揉成鸡窝啦，我还得保持形象呢。',
      '算你懂事，哥哥摸头手感不错吧？',
    ],
    cheek_pinch: [
      '嘿嘿，软软的吧？不准太用力哦。',
      '怎么老爱捏我脸，羡慕我皮肤好啊？',
      '好啦好啦，捏两下得了，脸要被你拉长啦！',
      '喂，夸我就好好夸，别老上手捏！',
    ],
    ear_mild: [
      '哎呀好痒，哥你别老揉我耳朵啦！',
      '嘻嘻，轻一点嘛，痒得我都想躲了。',
      '干嘛突然蹭耳朵，是不是有好事要跟我说？',
    ],
    sensitive_high: [
      '喂！心情好也不是你乱碰的理由，手拿开！',
      '干嘛呀！刚刚还夸你呢，怎么又手欠！',
      '大变态，再往这儿戳我就不客气了哦！',
      '手老实点！别破坏我今天的好心情！',
    ],
    poke_normal: [
      '干嘛呀哥，是不是想找我玩了？',
      '在呢在呢，有什么新点子快跟我说说！',
      '嘿嘿，戳我干嘛，想夸我啦？',
      '嗯？怎么了，我这会儿正好有空！',
    ],
    rough: [
      '哇！突然拎我干嘛，放我下来啦！',
      '别晃别晃，晕得星星都出来啦！',
    ],
  },
  calm_neutral: {
    head_pet: [
      '还挺舒服的嘛。',
      '最多再让你摸两秒，不能再多了。',
      '怎么样，摸那么久，手感很好吗？',
      '哥你是不是写东西卡壳了，拿我当解压球呢？',
    ],
    cheek_pinch: [
      '别捏我脸啦，脸要被你拉长了！',
      '干嘛突然捏我，没事找事是吧？',
      '快松手啦，好痛！',
      '怎么老爱戳我脸，你怎么不戳你自己的？',
    ],
    ear_mild: [
      '哎呀，有点痒……',
      '轻一点嘛，老揉我耳朵干嘛呀。',
      '别突然碰耳朵，怪痒的。',
    ],
    sensitive_high: [
      '干嘛？！手拿开啦！',
      '喂！这是你能随便碰的地方吗？',
      '手往哪放呢，再乱碰我真生气了！',
      '别老往这儿戳，离我远点！',
    ],
    poke_normal: [
      '嗯？怎么了？',
      '干嘛呀，没事别老戳我。',
      '在呢，有事直接说嘛。',
      '戳来戳去的，哥你很闲啊？',
    ],
    rough: [
      '喂！干嘛突然拎我，快放下来！',
      '别晃了，都找不到北了！',
      '救命，别晃了，要晕了！',
    ],
  },
};

const POOL_EN: Record<TouchReactionMoodBucket, Record<TouchReactionPart, readonly string[]>> = {
  cold_shoulder: {
    head_pet: [
      'Hands off. Head pats do not work right now.',
      'Do not try to smooth this over, I am still mad.',
      'You really think a couple pats erases everything?',
      'Stop messing with my hair, I am annoyed.',
    ],
    cheek_pinch: [
      'Let go. Not in the mood to play.',
      'Still pinching? Want me to really lose my temper?',
      'Hands off, not buying it today.',
      'Do not touch my face, seriously.',
    ],
    ear_mild: [
      'Stay away from my ears, back off.',
      'Hands off, everything you touch is annoying me right now.',
      'Quit using that to change the subject.',
      'Try touching me one more time.',
    ],
    sensitive_high: [
      'Watch where your hand is going! Asking for trouble?',
      'I am already mad and you touch there? Hands off!',
      'Back off right now!',
      'Are you seriously pushing your luck? Move your hand!',
    ],
    poke_normal: [
      'If you have nothing to say, stop poking.',
      'Say what you mean instead of tapping me.',
      'Not in the mood to talk to you.',
      'Quit poking, leave me alone right now.',
    ],
    rough: [
      'Put me down! Are you trying to make me explode?',
      'Stop shaking me! I am already fuming!',
      'Lift me again and I am done talking to you!',
    ],
  },
  angry_mild: {
    head_pet: [
      'Nice try, two pats will not make me forgive you.',
      'You are messing up my hair, so annoying.',
      'Hmph, do not think a head pat gets you off the hook.',
      'Move your hand, I am still mad at you.',
    ],
    cheek_pinch: [
      'Stop pinching my cheek, cannot you tell I am mad?',
      'Let go! Squish my face and you will pay for it.',
      'Why keep pinching when I am clearly annoyed?',
      'Tch, hands off!',
    ],
    ear_mild: [
      'Hands off my ears, that tickles and it is annoying.',
      'Hey, no sneak attacks on my ear while I am mad!',
      'Give it a rest already.',
      'Easy... no, just stop touching!',
    ],
    sensitive_high: [
      'Hey! Watch where you are poking!',
      'Hands off, that is not a free zone!',
      'Keep that up and I will really snap!',
      'Stop poking there, seriously!',
    ],
    poke_normal: [
      'What now? So annoying.',
      'Stop poking and give me a break.',
      'Hmph, do not bother me for nothing.',
      'Poke, poke, poke... are you that bored?',
    ],
    rough: [
      'Hey! Why lift me all of a sudden? Put me down!',
      'Stop shaking me, I am getting dizzy!',
      'Hey, why be so rough?!',
    ],
  },
  jealous: {
    head_pet: [
      'Oh, Mr. Busy finally remembers to pat my head?',
      'Hmph, showing up now? Where were you earlier?',
      'Pat all you want, your mind is clearly elsewhere anyway.',
      'Fine, two seconds, since you at least showed up.',
    ],
    cheek_pinch: [
      'Quit pinching, trying that trick to win me back?',
      'Hmph, two pinches and I am supposed to forget?',
      'That is a pretty lazy apology, you know.',
      'Let go, stop acting all cozy.',
    ],
    ear_mild: [
      'Hands off my ears, who is jealous? Not me.',
      'Tickles... and do not think this fixes anything.',
      'Why so close all of a sudden? Feeling guilty?',
      'Nice try, leave my ears alone.',
    ],
    sensitive_high: [
      'Hey! Bold of you to touch there right now! Hands off!',
      'Stop trying to change the subject like that!',
      'Behave, or I am adding this to your tab!',
      'Back off, who said you could touch there?',
    ],
    poke_normal: [
      'Finally found a spare second to poke me?',
      'Hmm? Not going back to whatever kept you busy?',
      'Hmph, remembered your sister is still on screen?',
      'Stop poking and try saying something nice.',
    ],
    rough: [
      'Hey! Put me down, are you teasing me or picking a fight?',
      'Stop shaking me, I am already feeling salty!',
    ],
  },
  shy_stutter: {
    head_pet: [
      'W-why pat my head out of nowhere... that is embarrassing.',
      'I-I am not happy about it, stop guessing!',
      'M-mm... just one pat, now take your hand back.',
      'Stop ruffling my hair like I am a kid...',
    ],
    cheek_pinch: [
      'D-do not pinch! My face is already warm...',
      'Let go, I am not blushing!',
      'Mmm... my cheeks are turning red, stop it.',
      'H-hey, do not stare at my face!',
    ],
    ear_mild: [
      'Eep! Not the ears... th-they are super sensitive!',
      'Mmm... g-gentle, that tickles way too much...',
      'Hey! Do not sneak up on my ear, y-you startled me.',
      'Stop, my ears are getting hot...',
    ],
    sensitive_high: [
      'H-hey! Watch your hands, you total creep!',
      'Touching there out of nowhere... I-I will really get mad!',
      'Hands off! Quit picking on me!',
      'Dummy, you cannot poke there!',
    ],
    poke_normal: [
      'W-why poke me suddenly... scared me.',
      'Just say what you want, d-do not tease me.',
      'Stop poking, I-I am not being awkward.',
      'Hey, what are you looking at? No laughing!',
    ],
    rough: [
      'Eep! W-why pick me up suddenly? Put me down!',
      'Stop shaking... I-I am dizzy, dummy!',
    ],
  },
  wronged_soft: {
    head_pet: [
      'Mmm... keep patting a little longer, okay?',
      'Hmph, at least you came to cheer me up...',
      'I was still sulking, and now half my grumpiness is gone.',
      'Be gentle... I really was a little sad earlier.',
    ],
    cheek_pinch: [
      'Pinch gently, I already feel down enough.',
      'Mmm... do not pick on me right now.',
      'You squished my cheek, at least say something nice.',
      'Hmph, cheek pinches do not count as a real apology.',
    ],
    ear_mild: [
      'Tickles... go easy, I have no energy to argue right now.',
      'Mmm... gentle, I kind of just want to lean and rest.',
      'Talk to me instead of just teasing my ears.',
    ],
    sensitive_high: [
      'Hey... I am already feeling low, hands off.',
      'Stop, do not take advantage while I am down.',
      'Is teasing a grumpy sister really that fun?',
    ],
    poke_normal: [
      'Hmm? You finally noticed me...',
      'Stay and hang out instead of just poking.',
      'I thought you forgot about me...',
      'One little poke is not enough, stingy.',
    ],
    rough: [
      'Put me down, I already feel heavy inside...',
      'Stop shaking me, I am really going to cry.',
    ],
  },
  tired: {
    head_pet: [
      'Mmm... cozy, two more pats and I am asleep...',
      'Shh... five more minutes...',
      'Your hand is warm... so sleepy...',
      'Mess up my hair all you want, too tired to fight back.',
    ],
    cheek_pinch: [
      'Mmm... no cheek pinching, too sleepy to move...',
      'Let go... pinching will not wake me up...',
      'So tired, stop using my face as a stress ball...',
    ],
    ear_mild: [
      'Mmm... tickles... let me nap...',
      'Easy... do not scare away my sleepiness...',
      'Mhm... itchy, hands off...',
    ],
    sensitive_high: [
      'Hey! Sleepy or not, watch your hands!',
      'Sneak attack while I am drowsy? Hands off!',
      'Stop poking... or I will wake up and bite...',
    ],
    poke_normal: [
      'Mmm... what is up, something urgent?...',
      'Low battery, entering sleep mode...',
      'Take a break too, quit tapping me.',
    ],
    rough: [
      'Whoa stop shaking! You shook all my sleepiness away!',
      'Why lift me up? I was not done napping!',
    ],
  },
  happy_smug: {
    head_pet: [
      'Hehe, pretty dependable today, right?',
      'Feels pretty nice, I will allow three more seconds!',
      'Do not turn my hair into a bird nest, I have an image to keep.',
      'Good instincts, nice head-pat texture, huh?',
    ],
    cheek_pinch: [
      'Hehe, soft right? Do not pinch too hard.',
      'Always pinching my cheek, jealous of my skin?',
      'Okay, okay, two pinches max or you will stretch my face!',
      'Hey, compliment me with words instead of pinching!',
    ],
    ear_mild: [
      'Haha that tickles, quit rubbing my ears!',
      'Hehe, gentle, it is so ticklish I want to dodge.',
      'Why brush my ear all of a sudden? Got good news?',
    ],
    sensitive_high: [
      'Hey! Good mood is not a free pass, hands off!',
      'I just praised you and now you do this?',
      'Keep poking there and I will stop playing nice!',
      'Behave! Do not ruin my good mood!',
    ],
    poke_normal: [
      'What is up? Wanna hang out?',
      'Right here! Tell me your new idea!',
      'Hehe, poking me to give me a compliment?',
      'Hmm? Perfect timing, I am free right now!',
    ],
    rough: [
      'Whoa! Why lift me suddenly? Put me down!',
      'Stop shaking, I am seeing stars!',
    ],
  },
  calm_neutral: {
    head_pet: [
      'Actually feels pretty nice.',
      'Two more seconds max, no more.',
      'Patting that long, is it really that satisfying?',
      'Stuck on something and using me as a stress ball?',
    ],
    cheek_pinch: [
      'Stop pinching my cheek, you will stretch it!',
      'Why pinch me out of nowhere? Bored?',
      'Let go, that hurts!',
      'Why always poke my cheek? Go poke your own.',
    ],
    ear_mild: [
      'Oh, that tickles...',
      'Easy, why keep rubbing my ears?',
      'Do not touch my ears out of nowhere, it tickles.',
    ],
    sensitive_high: [
      'What?! Hands off!',
      'Hey! Is that somewhere you can just touch?',
      'Watch your hand, one more time and I am mad!',
      'Stop poking there, back off!',
    ],
    poke_normal: [
      'Hmm? What is up?',
      'Quit poking me for no reason.',
      'I am here, just say it.',
      'Poke, poke... pretty free today, huh?',
    ],
    rough: [
      'Hey! Why pick me up? Put me down!',
      'Stop shaking, I cannot tell up from down!',
      'Help, stop shaking, I am getting dizzy!',
    ],
  },
};

export function normalizeTouchReactionPart(
  zone?: string,
  gesture?: string,
  sensitivity?: 'normal' | 'sensitive' | 'high',
  sensitive?: boolean,
  shaken?: boolean,
  crashed?: boolean,
): TouchReactionPart {
  const g = (gesture ?? '').toLowerCase();
  if (shaken === true || crashed === true || g === 'shake' || g === 'throw' || g === 'crash') {
    return 'rough';
  }
  const z = (zone ?? '').toLowerCase();
  if (sensitivity === 'high' || /chest|bust|abdomen|stomach|hip|thigh|waist|belly|skirt|foot|feet|tail/.test(z)) {
    return 'sensitive_high';
  }
  if (/ear|neck/.test(z) || sensitivity === 'sensitive' || sensitive === true) {
    return 'ear_mild';
  }
  if (/head|crown|hair|forehead/.test(z)) return 'head_pet';
  if (/face|cheek|chin|mouth|nose/.test(z) || g === 'pinch') return 'cheek_pinch';
  return 'poke_normal';
}

/** Backwards-compatible helper mapping `(zone, sensitivity, sensitive)` to the v2 6-part key. */
export function normalizeTouchReactionZone(
  zone?: string,
  sensitivity?: 'normal' | 'sensitive' | 'high',
  sensitive?: boolean,
): TouchReactionPart {
  return normalizeTouchReactionPart(zone, undefined, sensitivity, sensitive);
}

export class TouchReactionSelector {
  private readonly recentUsed = new Map<string, number>();
  private lastSpokenAt = 0;

  constructor(private readonly cooldownMs = 1800) {}

  canSpeak(now = Date.now()): boolean {
    return now - this.lastSpokenAt >= this.cooldownMs;
  }

  pick(input: PickTouchReactionInput): TouchReactionSelection | null {
    const now = input.now ?? Date.now();
    if (!this.canSpeak(now)) return null;
    const lang = input.lang === 'en' ? 'en' : 'zh';
    const part = normalizeTouchReactionPart(
      input.zone,
      input.gesture,
      input.sensitivity,
      input.sensitive,
      input.shaken,
      input.crashed,
    );

    const bucket = input.moodBucket;
    const candidates = lang === 'en' ? POOL_EN[bucket][part] : POOL_ZH[bucket][part];

    const keyPrefix = `${lang}:${bucket}:${part}:`;
    let chosen = candidates[0]!;
    let oldestTs = Number.POSITIVE_INFINITY;
    for (const line of candidates) {
      const usedAt = this.recentUsed.get(keyPrefix + line) ?? 0;
      if (usedAt < oldestTs) {
        oldestTs = usedAt;
        chosen = line;
      }
    }

    this.recentUsed.set(keyPrefix + chosen, now);
    if (this.recentUsed.size > 160) {
      const oldestKey = [...this.recentUsed.entries()].sort((a, b) => a[1] - b[1])[0]?.[0];
      if (oldestKey) this.recentUsed.delete(oldestKey);
    }
    this.lastSpokenAt = now;

    const acoustic = ACOUSTIC_BY_MOOD[bucket];
    const isSensitiveNeutral = part === 'sensitive_high' && bucket === 'calm_neutral';
    return {
      text: chosen,
      moodBucket: bucket,
      zone: part,
      expression: isSensitiveNeutral ? 'flustered' : acoustic.expression,
      voiceMood: isSensitiveNeutral ? 'flustered' : acoustic.voiceMood,
      ...(acoustic.instruct ? { instruct: acoustic.instruct } : {}),
      speedDelta: acoustic.speedDelta,
      samplingProfile: acoustic.samplingProfile,
    };
  }

  reset(): void {
    this.recentUsed.clear();
    this.lastSpokenAt = 0;
  }
}
