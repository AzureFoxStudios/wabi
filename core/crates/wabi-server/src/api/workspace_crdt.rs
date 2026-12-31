//! Yjs v1 wire format, UTF-16 text offsets, bounded materialization.
use base64::{engine::general_purpose::STANDARD,Engine};
use serde_json::Value;
use sha2::{Digest,Sha256};
use yrs::{Array,Doc,GetString,Map,MapRef,Options,Out,ReadTxn,StateVector,Text,Transact,Update,WriteTxn,branch::{Branch,BranchPtr},types::{ToJson,text::YChange},updates::encoder::Encode};
use crate::error::AppError;
use super::workspace::{Artifact,bad,sheet_rules};
use super::workspace_reader::{self as reader,Deleted};
type Result<T>=std::result::Result<T,AppError>;
pub(super) const MAX_DOCUMENT:usize=12*1024*1024;
/// The text of a document, in characters: the same number for every script. `MAX_DOCUMENT` stays the ceiling in bytes.
pub(super) const MAX_TEXT:usize=1024*1024;
pub(super) fn longer_than(text:&str,characters:usize)->bool{text.len()>characters&&text.chars().count()>characters}
fn bytes(text:&str,limit:usize)->Result<Vec<u8>>{if text.len()>limit*4/3+8{return Err(bad("Encoded update exceeds limit"));}let bytes=STANDARD.decode(text).map_err(|_|bad("Invalid update encoding"))?;if bytes.len()>limit{return Err(bad("Update exceeds limit"));}Ok(bytes)}
fn empty()->Doc{let mut options=Options::default();options.offset_kind=yrs::OffsetKind::Utf16;let doc=Doc::with_options(options);doc.get_or_insert_text("title");doc.get_or_insert_text("body");doc.get_or_insert_map("data");doc}
/// yrs deletes what stands in something deleted by calling itself, once for every box in a box, so this work gets
/// a thread with more room.
const ROOM:usize=256*1024*1024;
fn with_room<T:Send>(work:impl FnOnce()->Result<T>+Send)->Result<T>{
    std::thread::scope(|scope|std::thread::Builder::new().name("workspace".into()).stack_size(ROOM).spawn_scoped(scope,work)?.join().map_err(|_|bad("Update cannot be integrated"))?)
}
fn integrate(doc:&Doc,update:Update)->Result<()>{doc.transact_mut().apply_update(update).map_err(|_|bad("Update cannot be integrated"))}
/// yrs forgets a deletion that came before what it deletes, and leaves out all of one that begins with something
/// it has cleared away already. This deletes what is still there of it.
fn finish(doc:&Doc,deletes:&Deleted)->Result<()>{let left=deletes.undone(&doc.transact().snapshot());left.map_or(Ok(()),|update|integrate(doc,update))}
/// Takes out what waits for something that isn't there. Nobody sees it, and no check does either.
/// `deletes`: all the file was ever told to delete. yrs forgets half of what it can't do yet.
fn waiting(doc:&Doc,deletes:&Deleted)->Option<Update>{
    let state=doc.transact().state_vector();let parts=[doc.transact_mut().prune_pending(),deletes.left(&state)];
    Some(Update::merge_updates(parts.into_iter().flatten())).filter(|update|!update.is_empty())
}
/// A stored file. `doc` is what people see; what waits in it was stored by a server that didn't look, and
/// so was what can't be read: `unread` is its size.
struct Opened{doc:Doc,waits:Option<Update>,deletes:Deleted,unread:usize}
fn open(artifact:&Artifact)->Result<Opened>{
    let(doc,mut deletes,mut unread)=(empty(),Deleted::default(),0);
    if !artifact.checkpoint.is_empty(){
        let(update,gone)=reader::stored(&bytes(&artifact.checkpoint,MAX_DOCUMENT)?).ok_or_else(unreadable)?;integrate(&doc,update)?;deletes.add(gone);
    }
    for update in &artifact.updates{
        let raw=bytes(update,MAX_DOCUMENT)?;
        match reader::stored(&raw){Some((update,gone))=>{integrate(&doc,update)?;deletes.add(gone);}None=>unread+=raw.len()}
    }
    finish(&doc,&deletes)?;let waits=waiting(&doc,&deletes);Ok(Opened{doc,waits,deletes,unread})
}
fn unreadable()->AppError{bad("Workspace document cannot be read")}
pub(super) fn load(artifact:&Artifact)->Result<Doc>{with_room(||Ok(open(artifact)?.doc))}
fn snapshot(doc:&Doc)->Vec<u8>{doc.transact().encode_state_as_update_v1(&StateVector::default())}
/// Our pages write maps, and in them values, maps and texts. An older file may hold a list. Boxes in boxes are counted here without going into
/// them one by one: yrs calls itself for each. What stands where no page looks isn't taken: nothing would count it.
fn plain(doc:&Doc)->Result<()>{
    let mut left=vec![(Out::YText(doc.get_or_insert_text("title")),0),(Out::YText(doc.get_or_insert_text("body")),0),(Out::YMap(doc.get_or_insert_map("data")),0)];
    let transaction=doc.transact();let odd=||bad("Workspace holds something no page writes");
    while let Some((item,depth))=left.pop(){
        if depth>reader::MAX_DEPTH{return Err(bad("Workspace complexity limit exceeded"));}
        match item{
            Out::YMap(map)=>{
                let branch:&Branch=map.as_ref();if branch.len()>0{return Err(odd());}
                left.extend(map.iter(&transaction).filter(|(_,item)|!matches!(item,Out::Any(_))).map(|(_,item)|(item,depth+1)));
            }
            Out::YText(text)=>{
                let branch:&Branch=text.as_ref();if MapRef::from(BranchPtr::from(branch)).len(&transaction)>0{return Err(odd());}
                // Only something that is no letter makes the two differ.
                if text.len(&transaction) as usize!=text.get_string(&transaction).encode_utf16().count()&&text.diff(&transaction,YChange::identity).iter().any(|part|!matches!(part.insert,Out::Any(_))){return Err(odd());}
            }
            Out::YArray(list)=>{
                let branch:&Branch=list.as_ref();if MapRef::from(BranchPtr::from(branch)).len(&transaction)>0{return Err(odd());}
                left.extend(list.iter(&transaction).filter(|item|!matches!(item,Out::Any(_))).map(|item|(item,depth+1)));
            }
            _=>return Err(odd()),
        }
    }Ok(())
}
pub(super) fn data(doc:&Doc)->Result<Value>{plain(doc)?;let map=doc.get_or_insert_map("data");serde_json::to_value(map.to_json(&doc.transact())).map_err(|_|bad("Invalid workspace data"))}
/// Everything a stored document shows, as text. An address changed bit by bit
/// stands in no single piece of what is stored.
pub(crate) fn shown_text(stored:&Value)->std::result::Result<String,String>{
    let read=||->Result<String>{
        let artifact:Artifact=serde_json::from_value(stored.clone()).map_err(|_|bad("Workspace document cannot be read"))?;
        let doc=load(&artifact)?;
        // One statement each: opening a root waits for ever for a transaction that is still held.
        let title=doc.get_or_insert_text("title").get_string(&doc.transact());
        let body=doc.get_or_insert_text("body").get_string(&doc.transact());
        let mut text=format!("{title}\n{body}");strings(&data(&doc)?,&mut text);Ok(text)
    };read().map_err(|error|error.to_string())
}
fn strings(value:&Value,text:&mut String){match value{
    Value::String(one)=>{text.push('\n');text.push_str(one);}
    Value::Array(items)=>items.iter().for_each(|item|strings(item,text)),
    Value::Object(fields)=>fields.iter().for_each(|(key,item)|{text.push('\n');text.push_str(key);strings(item,text);}),_=>{}
}}
fn walk(value:&Value,depth:usize,count:&mut usize)->Result<()>{
    *count+=1;if depth>reader::MAX_DEPTH||*count>300000{return Err(bad("Workspace complexity limit exceeded"));}
    match value{
        Value::String(text)if text.len()>3*1024*1024=>return Err(bad("Cell or asset exceeds limit")),
        Value::Array(array)=>{if array.len()>100000{return Err(bad("Array limit exceeded"));}for item in array{walk(item,depth+1,count)?;}},
        Value::Object(object)=>{if object.len()>200000{return Err(bad("Object limit exceeded"));}for(key,item)in object{if key.len()>256{return Err(bad("Key limit exceeded"));}walk(item,depth+1,count)?;}},_=>{}
    }Ok(())
}
fn validate(doc:&Doc,kind:&str)->Result<String>{
    let transaction=doc.transact();if transaction.root_refs().any(|(name,_)|!["title","body","data"].contains(&name)){return Err(bad("Unknown workspace root"));}drop(transaction);
    let title=doc.get_or_insert_text("title").get_string(&doc.transact());if title.trim().is_empty()||title.chars().count()>200{return Err(bad("Title must contain 1–200 characters"));}
    if longer_than(&doc.get_or_insert_text("body").get_string(&doc.transact()),MAX_TEXT){return Err(bad("Document text exceeds limit"));}
    let value=data(doc)?;walk(&value,0,&mut 0)?;
    match kind{
        "document"=>{if value.as_object().is_none_or(|map|!map.is_empty()){return Err(bad("Document has unexpected structured data"));}},
        "sheets"=>sheet_rules::validate(&value)?,
        "present"=>super::workspace_present::validate_deck(&value)?,
        _=>return Err(bad("Unsupported workspace kind")),
    }
    if snapshot(doc).len()>MAX_DOCUMENT{return Err(bad("Workspace exceeds supported size"));}Ok(title)
}
/// `lost`: how many bytes of the stored file go with the next save, because nobody could ever see them.
/// `anew`: `snapshot` has to be stored, not the edit alone. Piece by piece the file would bring back what was
/// left out, and forget what waited.
pub(super) struct MergeResult{pub snapshot:String,pub delta:String,pub state:String,pub title:String,pub changed:bool,pub lost:usize,pub anew:bool}
/// `guarded`: whoever writes may not change protected cells.
pub(super) fn merge(artifact:&Artifact,update:Option<&str>,vector:&str,guarded:bool)->Result<MergeResult>{with_room(||{
    let vector=if vector.is_empty(){StateVector::default()}else{reader::state(&bytes(vector,65536)?).ok_or_else(||bad("Invalid state vector"))?};
    let Opened{mut doc,mut waits,deletes,unread}=open(artifact)?;let(before,anew)=(snapshot(&doc),unread>0||waits.is_some());
    let protects=artifact.kind=="sheets"&&!artifact.protected_ranges.is_empty();
    let seen=if guarded&&protects&&update.is_some(){Some(data(&doc)?)}else{None};
    if let Some(update)=update{
        let(update,deleted)=reader::edit(&bytes(update,MAX_DOCUMENT)?).ok_or_else(||bad("Invalid collaborative update"))?;
        integrate(&doc,update)?;finish(&doc,&deleted)?;
        if waiting(&doc,&deleted).is_some(){return Err(AppError::Incomplete("This change builds on something this server never got. Your work is retained; send all of it together."));}
    }
    // What is stored is shown as it is. The rules are for what is new.
    let mut title=if update.is_some(){validate(&doc,&artifact.kind)?}else{String::new()};
    if let Some(seen)=seen{sheet_rules::enforce(&seen,&data(&doc)?,&artifact.protected_ranges)?;}
    let mut after=snapshot(&doc);let changed=before!=after;let mut lost=0;
    if changed{
        lost=unread;
        // What waited may have what it needs now. It gets the look nobody gave it, and nobody knows whose it is.
        if let Some(update)=waits.take(){
            let size=update.encode_v1().len();
            let look=||->Result<String>{
                let shown=if protects{Some(data(&doc)?)}else{None};
                integrate(&doc,update)?;finish(&doc,&deletes)?;waits=waiting(&doc,&deletes);let title=validate(&doc,&artifact.kind)?;
                if let Some(shown)=shown{sheet_rules::enforce(&shown,&data(&doc)?,&artifact.protected_ranges)?;}
                Ok(title)
            };
            match look(){
                Ok(new)=>{title=new;after=snapshot(&doc);}
                Err(_)=>{lost+=size;waits=None;doc=empty();integrate(&doc,reader::stored(&after).ok_or_else(unreadable)?.0)?;}
            }
        }
    }
    let state=doc.transact().state_vector().encode_v1();let delta=doc.transact().encode_state_as_update_v1(&vector);
    if changed{let(stored,dropped)=with_waiting(waits,after)?;after=stored;lost+=dropped;}
    Ok(MergeResult{changed,lost,anew,snapshot:STANDARD.encode(after),delta:STANDARD.encode(delta),state:STANDARD.encode(state),title})
})}
/// What still waits stays with the file as long as there is room. Nobody sees it, and it is looked at before it shows.
fn with_waiting(waits:Option<Update>,shown:Vec<u8>)->Result<(Vec<u8>,usize)>{
    let Some(update)=waits else{return Ok((shown,0));};
    let size=update.encode_v1().len();let all=Update::merge_updates([reader::stored(&shown).ok_or_else(unreadable)?.0,update]).encode_v1();
    Ok(if all.len()>MAX_DOCUMENT{(shown,size)}else{(all,0)})
}
pub(super) fn body_hash(artifact:&Artifact)->Result<String>{let doc=load(artifact)?;let text=doc.get_or_insert_text("body").get_string(&doc.transact());Ok(Sha256::digest(text.as_bytes()).iter().map(|byte|format!("{byte:02x}")).collect::<String>())}
/// The new checkpoint, and how many bytes went that nobody could ever see.
pub(super) fn replace_body(artifact:&Artifact,expected:&str,proposal:&str)->Result<(String,usize)>{with_room(||{
    let Opened{doc,waits,unread,..}=open(artifact)?;let body=doc.get_or_insert_text("body");let current=body.get_string(&doc.transact());
    if Sha256::digest(current.as_bytes()).iter().map(|byte|format!("{byte:02x}")).collect::<String>()!=expected{return Err(AppError::Conflict("Text changed after this suggestion was made. Review it against the current text; nothing was replaced.".into()));}
    {let mut transaction=doc.transact_mut();let length=body.len(&transaction);body.remove_range(&mut transaction,0,length);body.insert(&mut transaction,0,proposal);}
    validate(&doc,&artifact.kind)?;let shown=snapshot(&doc);let(stored,dropped)=with_waiting(waits,shown)?;Ok((STANDARD.encode(stored),unread+dropped))
})}

#[cfg(test)]
mod tests{
    use super::*;
    use super::super::workspace::{Role,sheet_rules::ProtectedRange};
    use yrs::Any;
    fn read(bytes:&[u8])->Option<Update>{Some(reader::stored(bytes)?.0)}
    fn fork(doc:&Doc)->Doc{let next=empty();integrate(&next,read(&snapshot(doc)).unwrap()).unwrap();next}
    // Each gives back its edit, as the page sends it: what it brings and deletes, and nothing else.
    fn set(doc:&Doc,key:&str,value:Value)->Vec<u8>{let data=doc.get_or_insert_map("data");let mut turn=doc.transact_mut();data.insert(&mut turn,key,Any::from_json(&value.to_string()).unwrap());turn.encode_update_v1()}
    fn change(doc:&Doc,name:&str,edit:impl FnOnce(&yrs::TextRef,&mut yrs::TransactionMut))->Vec<u8>{let text=doc.get_or_insert_text(name);let mut turn=doc.transact_mut();edit(&text,&mut turn);turn.encode_update_v1()}
    fn write(doc:&Doc,name:&str,text:&str)->Vec<u8>{change(doc,name,|place,turn|place.insert(turn,0,text))}
    fn stored(kind:&str,checkpoint:&Doc,updates:&[Vec<u8>])->Artifact{
        Artifact{id:"file".into(),owner_user_id:1,kind:kind.into(),format:"native".into(),title:String::new(),mode:"live".into(),generation:1,access_revision:1,sequence:1,grants:Default::default(),channel_id:None,channel_role:Role::Viewer,checkpoint:STANDARD.encode(snapshot(checkpoint)),updates:updates.iter().map(|update|STANDARD.encode(update)).collect(),reviews:vec![],created_at:0,updated_at:0,protected_ranges:vec![]}
    }
    fn sent(artifact:&Artifact,update:&[u8])->Result<MergeResult>{merge(artifact,Some(&STANDARD.encode(update)),"",false)}
    /// The way the server stores it.
    fn keep(file:&mut Artifact,edit:&[u8],result:MergeResult){if result.anew{file.checkpoint=result.snapshot;file.updates.clear();}else if result.changed{file.updates.push(STANDARD.encode(edit));}}
    fn shown(encoded:&str)->Doc{let doc=empty();integrate(&doc,read(&STANDARD.decode(encoded).unwrap()).unwrap()).unwrap();doc}
    fn text(doc:&Doc,name:&str)->String{doc.get_or_insert_text(name).get_string(&doc.transact())}
    fn plan()->Doc{let doc=empty();write(&doc,"title","Plan");write(&doc,"body","Words");doc}

    /// Files from before: the server kept what it couldn't see yet.
    #[test]fn what_waits_in_a_stored_file_shows_only_after_a_look(){
        let base=plan();let ahead=fork(&base);
        let first=write(&ahead,"body","One. ");
        let good=write(&ahead,"body","Two. ");
        let bad=write(&ahead,"title",&"long ".repeat(60));

        // It is there, nobody gets it, and the file opens.
        let file=stored("document",&base,&[good.clone()]);
        let answer=merge(&file,None,"",false).unwrap();
        assert!(!answer.changed&&answer.lost==0);let page=shown(&answer.delta);
        assert!(!page.transact().has_missing_updates());assert_eq!(text(&page,"body"),"Words");
        assert_eq!(shown_text(&serde_json::to_value(&file).unwrap()).unwrap(),"Plan\nWords");
        // Another change leaves it alone, also when the file is written anew.
        let other=fork(&base);let mine=write(&other,"body","Mine. ");
        let next=sent(&file,&mine).unwrap();assert_eq!((next.lost,text(&shown(&next.delta),"body")),(0,"Mine. Words".into()));
        let mut anew=stored("document",&base,&[]);anew.checkpoint=next.snapshot;
        assert_eq!(text(&load(&anew).unwrap(),"body"),"Mine. Words");
        // What was missing comes, and both show.
        let whole=sent(&anew,&first).unwrap();assert_eq!(whole.lost,0);
        let body=text(&shown(&whole.delta),"body");assert!(body.contains("Two. One. ")&&body.contains("Mine. "),"{body}");

        // What the rules don't allow no longer locks everybody out.
        let file=stored("document",&base,&[bad.clone()]);
        let both=fork(&base);integrate(&both,read(&first).unwrap()).unwrap();integrate(&both,read(&good).unwrap()).unwrap();
        let freed=sent(&file,&snapshot(&both)).unwrap();
        assert!(freed.changed&&freed.lost>0,"it has to be written anew without it");assert_eq!(freed.title,"Plan");
        let mut after=file.clone();after.checkpoint=freed.snapshot;after.updates.clear();
        let after=merge(&after,None,"",false).unwrap();assert_eq!((after.lost,text(&shown(&after.delta),"body")),(0,"Two. One. Words".into()));
    }
    #[test]fn what_waits_in_a_stored_file_changes_no_protected_cell(){
        let book:Value=serde_json::from_str(include_str!("../../tests/fixtures/shared_sheet.json")).unwrap();
        let named=|n:u64|format!("00000000-0000-4000-8000-{n:012}");
        let base=plan();set(&base,"schema",book["schema"].clone());set(&base,"sheets",book["sheets"].clone());
        let owners=fork(&base);let owned=set(&owners,"sheets",book["sheets"].clone());
        for(column,kept)in[(named(16),false),(named(17),true)]{
            let theirs=fork(&owners);let mut sheets=book["sheets"].clone();
            sheets[named(1)][format!("cf:{}",named(9002))]=serde_json::json!({"id":named(9002),"order":99,"r0":named(10),"r1":named(10),"c0":column,"c1":column,"op":"notempty","fill":"#ffffff","color":"#ffffff"});
            let mut file=stored("sheets",&base,&[set(&theirs,"sheets",sheets.clone())]);
            file.protected_ranges=vec![ProtectedRange{id:named(9001),sheet_id:named(1),rows:vec![named(10)],columns:vec![named(16)],label:"Total".into()}];
            let next=sent(&file,&owned).unwrap();
            assert_eq!(data(&shown(&next.delta)).unwrap()["sheets"],if kept{sheets}else{book["sheets"].clone()});
            assert_eq!(next.lost==0,kept);
        }
    }
    #[test]fn a_stored_change_nobody_can_read_holds_up_nobody(){
        let base=plan();let next=fork(&base);let mut broken=write(&next,"body","MARK");let at=broken.windows(4).position(|part|part==b"MARK").unwrap();broken[at]=0xff;
        let file=stored("document",&base,&[broken]);
        assert_eq!(text(&load(&file).unwrap(),"body"),"Words");assert!(!merge(&file,None,"",false).unwrap().changed);
        let other=fork(&base);let saved=sent(&file,&write(&other,"body","Mine. ")).unwrap();assert!(saved.lost>0);assert_eq!(text(&shown(&saved.snapshot),"body"),"Mine. Words");
        let(checkpoint,lost)=replace_body(&file,&body_hash(&file).unwrap(),"New").unwrap();
        assert!(lost>0);assert_eq!(text(&shown(&checkpoint),"body"),"New");
    }
    /// Two people at work, pieces in the order they were made, deleting and putting back: nobody is ever sent away.
    #[test]fn everyday_work_builds_on_nothing_missing(){
        let base=plan();let mut file=stored("document",&base,&[]);let people=[fork(&base),fork(&base)];
        // The page never cuts an emoji in two.
        let near=|body:&yrs::TextRef,turn:&yrs::TransactionMut,at:u32|{let mut end=0;for letter in body.get_string(turn).chars(){if end>=at{break;}end+=letter.len_utf16() as u32;}end};
        for round in 0..60usize{
            let me=&people[round%2];
            let edit=match round%5{
                0|1=>write(me,"body",&format!("คน 🙂 {round} ")),
                2=>change(me,"body",|body,turn|{let length=body.len(turn);let(from,to)=(near(body,turn,length/3),near(body,turn,length*2/3));body.remove_range(turn,from,to-from);}),
                3=>change(me,"body",|body,turn|{let(first,middle)=(near(body,turn,2),near(body,turn,body.len(turn)/2));body.insert(turn,middle,"middle ");body.remove_range(turn,0,first);}),
                _=>change(me,"title",|title,turn|{title.insert(turn,0,"T");title.remove_range(turn,0,1);}),
            };
            let result=sent(&file,&edit).unwrap_or_else(|error|panic!("{round}: {error}"));assert_eq!(result.lost,0);
            if round%7==0{file.checkpoint=result.snapshot;file.updates.clear();}else{file.updates.push(STANDARD.encode(edit));}
            // The other one hears of it only sometimes, and sends more than is new.
            if round%3==0{let other=&people[1-round%2];integrate(other,read(&STANDARD.decode(&result.delta).unwrap()).unwrap()).unwrap();assert!(waiting(other,&Deleted::default()).is_none());let again=sent(&file,&snapshot(&load(&file).unwrap())).unwrap();assert_eq!(text(&shown(&again.delta),"body"),text(&load(&file).unwrap(),"body"));}
        }
        let all=sent(&file,&snapshot(&people[0])).unwrap();let now=shown(&all.delta);integrate(&people[0],read(&snapshot(&now)).unwrap()).unwrap();
        assert_eq!(text(&people[0],"body"),text(&now,"body"));
        // What the server has is enough to say what it lacks.
        let lacks=reader::state(&STANDARD.decode(merge(&stored("document",&base,&[]),None,"",false).unwrap().state).unwrap()).unwrap();
        assert!(sent(&stored("document",&base,&[]),&people[0].transact().encode_state_as_update_v1(&lacks)).is_ok());
    }
    /// A deletion that came before what it deletes, and one half of which came: it is done when the rest is there.
    #[test]fn a_stored_deletion_waits_for_all_it_deletes(){
        let base=plan();let ahead=fork(&base);
        let letters=["a","b","c"].map(|letter|change(&ahead,"body",|body,turn|{let end=body.len(turn);body.insert(turn,end,letter);}));
        let gone=change(&ahead,"body",|body,turn|{let end=body.len(turn);body.remove_range(turn,end-2,2);});
        for first in [0,1]{
            // The old server had the first letter, or not even that.
            let mut file=stored("document",&base,&letters[..first].iter().cloned().chain([gone.clone()]).collect::<Vec<_>>());
            for letter in &letters[first..]{let next=sent(&file,letter).unwrap();assert_eq!(next.lost,0);keep(&mut file,letter,next);}
            assert_eq!(text(&load(&file).unwrap(),"body"),"Wordsa","{first}");
        }
        // Or it took all of it and never looked.
        let mut file=stored("document",&base,&[&[gone][..],&letters[..]].concat());
        assert_eq!(text(&load(&file).unwrap(),"body"),"Wordsa");
        let more=write(&fork(&base),"body","More ");let next=sent(&file,&more).unwrap();assert_eq!((next.lost,text(&shown(&next.delta),"body")),(0,"More Wordsa".into()));
        file.checkpoint=next.snapshot;file.updates.clear();assert_eq!(text(&load(&file).unwrap(),"body"),"More Wordsa");
    }
    /// A page tells what it deletes as one stretch. The part of it that went with a box somebody else deleted doesn't keep the rest.
    #[test]fn a_deletion_reaches_past_what_is_cleared_away(){
        let base=plan();{let data=base.get_or_insert_map("data");data.insert(&mut base.transact_mut(),"box",yrs::MapPrelim::from([("old",1)]));}
        let mine=fork(&base);
        {let Out::YMap(place)=mine.get_or_insert_map("data").get(&mine.transact(),"box").unwrap() else{panic!()};let mut turn=mine.transact_mut();place.insert(&mut turn,"a",1);place.insert(&mut turn,"b",2);}
        write(&mine,"body","Mine ");
        let theirs=fork(&mine);{let data=theirs.get_or_insert_map("data");data.remove(&mut theirs.transact_mut(),"box").unwrap();}
        change(&mine,"body",|body,turn|body.remove_range(turn,0,5));
        {let data=mine.get_or_insert_map("data");data.remove(&mut mine.transact_mut(),"box").unwrap();}
        assert_eq!(text(&theirs,"body"),"Mine Words");
        let all=snapshot(&mine);
        let next=sent(&stored("document",&theirs,&[]),&all).unwrap();assert_eq!(text(&shown(&next.delta),"body"),"Words");
        // The same out of a file, where the deletion was put behind the rest.
        assert_eq!(text(&load(&stored("document",&theirs,&[all])).unwrap(),"body"),"Words");
    }
    /// Nothing may ride along behind an edit.
    #[test]fn an_edit_ends_where_it_says(){
        let base=plan();let mut edit=write(&fork(&base),"body","One ");assert!(sent(&stored("document",&base,&[]),&edit).is_ok());
        edit.extend(b"more");assert!(sent(&stored("document",&base,&[]),&edit).is_err());
        // One that was stored that way stays readable.
        assert_eq!(text(&load(&stored("document",&base,&[edit])).unwrap(),"body"),"One Words");
        let mut state=base.transact().state_vector().encode_v1();assert!(reader::state(&state).is_some());state.push(0);assert!(reader::state(&state).is_none());
    }
    /// Skipping what can't be read may leave a file no rule would let in. People can open it and put it right.
    #[test]fn a_file_that_lost_its_title_opens_and_takes_a_new_one(){
        let base=plan();let next=fork(&base);let mut broken=write(&next,"title","MARK");let at=broken.windows(4).position(|part|part==b"MARK").unwrap();broken[at]=0xff;
        let gone=change(&next,"title",|title,turn|title.remove_range(turn,4,4));
        let file=stored("document",&base,&[broken,gone]);
        let answer=merge(&file,None,"",false).unwrap();assert_eq!(text(&shown(&answer.delta),"title"),"");
        let page=shown(&answer.delta);assert_eq!(sent(&file,&write(&page,"title","Again")).unwrap().title,"Again");
    }
    /// No page of ours writes a shared list. What is stored with one can be read, and nothing new brings one.
    #[test]fn a_stored_list_still_opens(){
        let base=plan();let ahead=fork(&base);
        let list={let data=ahead.get_or_insert_map("data");let mut turn=ahead.transact_mut();data.insert(&mut turn,"list",yrs::ArrayPrelim::from(["a","b"]));turn.encode_update_v1()};
        assert_eq!(data(&load(&stored("sheets",&base,&[list.clone()])).unwrap()).unwrap(),serde_json::json!({"list":["a","b"]}));
        assert!(sent(&stored("document",&base,&[]),&list).is_err());
    }
    /// Edits with bytes turned, cut out and put in: the answer is yes or no, and what was taken opens again.
    #[test]fn a_damaged_edit_gets_an_answer(){
        let base=plan();let ahead=fork(&base);
        let mut edits=vec![write(&ahead,"body","One 🙂 "),change(&ahead,"body",|body,turn|body.remove_range(turn,1,3)),write(&ahead,"title","คน "),snapshot(&ahead)];
        edits.push({let data=ahead.get_or_insert_map("data");let mut turn=ahead.transact_mut();data.insert(&mut turn,"box",yrs::MapPrelim::from([("a",1),("b",2)]));turn.encode_update_v1()});
        edits.push(set(&ahead,"value",serde_json::json!({"a":[1,"two",null,true,{"b":2.5}]})));
        let mut dice=0x2545_f491_4f6c_dd1du64;let mut next=|below:usize|{dice^=dice<<13;dice^=dice>>7;dice^=dice<<17;(dice%below as u64) as usize};
        for round in 0..600{
            let mut edit=edits[next(edits.len())].clone();
            for _ in 0..1+next(3){let at=next(edit.len());match next(4){0=>edit[at]=next(256) as u8,1=>edit[at]^=1<<next(8),2=>{edit.remove(at);if edit.is_empty(){edit.push(0);}},_=>edit.insert(at,[0,1,127,128,255][next(5)])}}
            let mut file=stored("document",&base,&[]);
            if let Ok(result)=sent(&file,&edit){keep(&mut file,&edit,result);assert!(load(&file).is_ok()&&merge(&file,None,"",false).is_ok(),"{round}: {edit:?}");}
        }
    }
    /// Boxes where no page writes any, and no other check looks.
    #[test]fn nothing_hides_beside_what_the_page_shows(){
        use yrs::{ArrayRef,MapPrelim,TextPrelim};
        let base=plan();let file=stored("document",&base,&[]);
        let hide:[(&str,fn(&Doc)->Vec<u8>);4]=[
            ("in the words",|doc|change(doc,"body",|body,turn|{body.insert_embed(turn,2,MapPrelim::default());})),
            ("in the title",|doc|change(doc,"title",|title,turn|{title.insert_embed(turn,2,TextPrelim::new("x"));})),
            ("beside the data",|doc|{let data=doc.get_or_insert_map("data");let mut turn=doc.transact_mut();let branch:&Branch=data.as_ref();ArrayRef::from(BranchPtr::from(branch)).insert(&mut turn,0,MapPrelim::default());turn.encode_update_v1()}),
            ("beside the words",|doc|{let body=doc.get_or_insert_text("body");let mut turn=doc.transact_mut();let branch:&Branch=body.as_ref();MapRef::from(BranchPtr::from(branch)).insert(&mut turn,"x",MapPrelim::default());turn.encode_update_v1()}),
        ];
        for(place,change)in hide{let answer=sent(&file,&change(&fork(&base)));assert!(matches!(&answer,Err(AppError::BadRequest(why))if why.contains("no page writes")),"{place}");}
    }
}
