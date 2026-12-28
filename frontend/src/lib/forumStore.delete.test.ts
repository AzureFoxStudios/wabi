import { test, expect, mock } from 'bun:test';
import { get } from 'svelte/store';
let respond: (url:string,init?:RequestInit)=>Promise<Response>;
mock.module('$lib/authSession',()=>({getAuthToken:()=> 'fixture-token',onAuthSessionCleared:()=>()=>{}}));
mock.module('$lib/serverUrl',()=>({getServerUrl:()=> 'https://fixture.invalid'}));
mock.module('./api/channelAccess',()=>({fetchChannel:(_channel:string,url:string,init?:RequestInit)=>respond(url,init)}));
mock.module('./fileLinks/uploadLinkStore',()=>({signUploadUrl:(url:string)=>url}));
mock.module('./groupAccess',()=>({groupMembership:{realm:()=>{},onContextChanged:()=>()=>{},onRevoked:()=>()=>{}}}));
const {createForumWorkspace}=await import('./forumStore');
const post={post_id:'starter',thread_id:'thread',channel_id:'forum',author_user_id:2,title:'Title',body:'Body',is_thread_starter:true,created_at_micros:1};
const json=(body:unknown,status=200)=>Promise.resolve(new Response(JSON.stringify(body),{status}));
test('confirmed deletion removes the thread and clears its selected view',async()=>{
 const w=createForumWorkspace();respond=()=>json({threads:[post]});await w.loadThreads('forum');w.forumSelectedThreadIdStore.set('thread');
 respond=(_url,init)=>{expect(init?.method).toBe('DELETE');return json({deleted:true});};
 expect(await w.deleteForumPost('forum','thread','starter')).toBe(true);expect(get(w.forumThreadsStore)).toEqual([]);expect(get(w.forumSelectedThreadIdStore)).toBeNull();w.dispose();
});
test('rejected deletion keeps the post visible and surfaces an error',async()=>{
 const w=createForumWorkspace();respond=()=>json({threads:[post]});await w.loadThreads('forum');respond=()=>json({},403);
 expect(await w.deleteForumPost('forum','thread','starter')).toBe(false);expect(get(w.forumThreadsStore)).toHaveLength(1);expect(get(w.forumErrorStore)).toContain('403');w.dispose();
});
test('late acknowledgement does not mutate a replacement channel',async()=>{
 const w=createForumWorkspace();respond=()=>json({threads:[post]});await w.loadThreads('forum');let resolve!:(value:Response)=>void;respond=()=>new Promise(done=>resolve=done);
 const pending=w.deleteForumPost('forum','thread','starter');respond=()=>json({threads:[{...post,post_id:'new',channel_id:'other'}]});await w.loadThreads('other');resolve(new Response('{"deleted":true}'));
 expect(await pending).toBe(false);expect(get(w.forumThreadsStore)[0].post_id).toBe('new');w.dispose();
});
test('a refused edit, deletion or solution shows the server reason',async()=>{
 const w=createForumWorkspace();respond=()=>json({threads:[post]});await w.loadThreads('forum');
 respond=()=>json({error:'Only the author, or staff who outrank the author, can delete this post'},403);
 expect(await w.deleteForumPost('forum','thread','starter')).toBe(false);expect(get(w.forumErrorStore)).toBe('Only the author, or staff who outrank the author, can delete this post');
 respond=()=>json({error:"Only the author, or staff who outrank the author, can edit this post's text"},403);
 expect(await w.updateForumPost('forum','thread','starter',{body:'new'})).toBeNull();expect(get(w.forumErrorStore)).toBe("Only the author, or staff who outrank the author, can edit this post's text");
 respond=()=>json({error:'Only the thread\'s author, or staff who outrank them, can choose its solution'},403);
 expect(await w.markSolution('forum','thread','starter')).toBeNull();expect(get(w.forumErrorStore)).toContain('choose its solution');
 expect(get(w.forumThreadsStore)[0].body).toBe('Body');w.dispose();
});
test('renaming a label keeps the title and the other labels, and touches only threads that carry it',async()=>{
 const other={...post,post_id:'other',thread_id:'other',tags:[],category:'Phone'};
 const w=createForumWorkspace();respond=()=>json({threads:[{...post,tags:['kept'],category:'General'},other]});await w.loadThreads('forum');
 const sent:unknown[]=[];respond=(_url,init)=>{if(init?.method==='PUT'){sent.push(JSON.parse(String(init.body)));return json({...post,tags:['kept'],category:'Renamed'});}return json({threads:[]});};
 expect(await w.renameForumLabel('forum','general','Renamed')).toBe(true);
 expect(sent).toEqual([{body:'Body',title:'Title',tags:['kept'],category:'Renamed'}]);w.dispose();
});
test('an edit of the text keeps the labels',async()=>{
 const w=createForumWorkspace();respond=()=>json({threads:[{...post,tags:['kept'],category:'General'}]});await w.loadThreads('forum');
 let sent:unknown;respond=(_url,init)=>{sent=JSON.parse(String(init?.body));return json(post);};
 await w.updateForumPost('forum','thread','starter',{body:'New'});
 expect(sent).toEqual({body:'New',title:'Title',tags:['kept'],category:'General'});w.dispose();
});
test('a refused new thread, reply or vote shows the server reason',async()=>{
 const w=createForumWorkspace();respond=()=>json({threads:[post]});await w.loadThreads('forum');
 respond=()=>json({error:'You are muted in this channel'},403);
 expect(await w.createThread('forum','B','T',[])).toBeNull();expect(get(w.forumErrorStore)).toBe('You are muted in this channel');
 w.forumErrorStore.set(null);
 expect(await w.createPost('forum','thread','B')).toBeNull();expect(get(w.forumErrorStore)).toBe('You are muted in this channel');
 w.forumErrorStore.set(null);
 expect(await w.votePost('forum','thread','starter','up')).toBeNull();expect(get(w.forumErrorStore)).toBe('You are muted in this channel');
 expect(get(w.forumThreadsStore)).toHaveLength(1);expect(get(w.forumThreadsStore)[0].votes_up).toBe(0);w.dispose();
});
test('a refused new thread, reply or vote without a JSON reason keeps the fallback text',async()=>{
 const w=createForumWorkspace();respond=()=>json({threads:[post]});await w.loadThreads('forum');
 respond=()=>Promise.resolve(new Response('nope',{status:403,statusText:'Forbidden'}));
 expect(await w.createThread('forum','B','T',[])).toBeNull();expect(get(w.forumErrorStore)).toBe('Failed to create thread: Forbidden');
 expect(await w.createPost('forum','thread','B')).toBeNull();expect(get(w.forumErrorStore)).toBe('Failed to create post: Forbidden');
 expect(await w.votePost('forum','thread','starter','up')).toBeNull();expect(get(w.forumErrorStore)).toBe('Failed to vote: Forbidden');
 expect(get(w.forumThreadsStore)).toHaveLength(1);w.dispose();
});
test('an answer that was asked for before a vote does not take the vote away',async()=>{
 const w=createForumWorkspace();const at=(votes_up:number,my_vote:string|null)=>({...post,votes_up,my_vote});
 respond=()=>json({threads:[at(0,null)]});await w.loadThreads('forum');
 let late!:(value:Response)=>void;respond=()=>new Promise(done=>late=done);const pending=w.loadPosts('forum','thread');
 respond=()=>json(at(1,'up'));await w.votePost('forum','thread','starter','up');
 late(new Response(JSON.stringify({posts:[at(0,null)]})));await pending;
 const seen=()=>{const [p]=get(w.forumPostsByThreadStore).get('thread')!;return [p.votes_up,p.my_vote];};
 expect(seen()).toEqual([1,'up']);
 // What is asked for afterwards is newer: it counts as it is, also when it was switched elsewhere.
 respond=()=>json({posts:[at(3,'down')]});await w.loadPosts('forum','thread');expect(seen()).toEqual([3,'down']);w.dispose();
});
test('on an older server the vote given here stays known, and is marked as final',async()=>{
 const w=createForumWorkspace();respond=()=>json({posts:[post],threads:[post]});await w.loadThreads('forum');
 respond=()=>json({...post,votes_up:1});await w.votePost('forum','thread','starter','up');
 respond=()=>json({posts:[{...post,votes_up:1}]});await w.loadPosts('forum','thread');
 const [p]=get(w.forumPostsByThreadStore).get('thread')!;expect([p.votes_up,p.my_vote,p.vote_final]).toEqual([1,'up',true]);w.dispose();
});
